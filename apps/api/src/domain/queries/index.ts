/**
 * Tầng đọc (architecture §8.3) — "tính khi đọc, cache khi cần".
 *
 *An toàn đa công ty: mọi câu query đi qua `withScope` / `scopedAggregate`
 * (lib/mongo.ts) — scope `$match` được ép vào ĐẦU pipeline, không đường nào đọc chéo
 * công ty (§7.5, §19.5-3).
 *
 * Projection ở mọi danh sách: không trả `purpose`, `history[]`, `attachments[]` (§8.7).
 */

import {
  CASH_LIKE_ACCOUNT_KINDS,
  DOC_KIND_LABEL,
  ROLE_LABEL,
  addDays,
  dayEndOf,
  dayStartOf,
  daysUntil,
  formatMoney,
  isCashLikeAccountKind,
  isExecutorRole,
  maturity,
  maturityLabel,
  money,
  monthBoundsUtc,
  statusLabel,
  today,
  type CashflowGroup,
  type CashflowPeriod,
  type DocKind,
  type FundKind,
  type Role,
} from '@fingate/shared';
import { Models } from '../../db/models.ts';
import { cacheThrough } from '../../lib/cache.ts';
import { parseSort } from '../../lib/sort.ts';
import { oid, scopedAggregate, scopedCount, withScope, type Scope } from '../../lib/mongo.ts';
import { waitingDays } from '../calendar/index.ts';
import { parseRate, simpleInterest } from '../loan-schedule/index.ts';
import type { ScopeLike } from '../types.ts';
import { bookedBalance } from '../ledger/index.ts';
import { findRuleByCode, isRuleEnabledFor } from '../automation/engine.ts';
import { resolveLoanAmount, submittedAmountOf, type HistoryLike } from '../automation/policy.ts';
import { PLANNED_FLOW_STATUSES } from '../ledger/planned.ts';
import { executedSum } from '../reports/aggregate.ts';
import { groupSettlements, loadDebtSettlements, loadLoanSettlements } from '../reports/refs.ts';
import { tagFilterSuffix } from './dashboard-tags.ts';
import { badgeCacheKey } from './badge-cache.ts';
import { cashRequiresKttForMany } from '../workflow/cash-approval.ts';

/** Tiền trên wire: minor là STRING (arch §6). */
export interface WireAmount {
  minor: string;
  currency: string;
  decimals: number;
}

export const DECISION_STATUSES = [
  'pending.ktt',
  'pending.pgd',
  'pending.gd',
  'pending.ptg',
  'pending.chairman',
] as const;

/** Phiếu chi đã duyệt xong, đang nằm ở bàn kế toán chờ thực thi (chi). */
export const EXECUTION_STATUSES = ['approved', 'processing'] as const;

export const OPEN_STATUSES = [...DECISION_STATUSES, 'draft', 'changes_requested', 'approved', 'processing'];

export function wire(minor: bigint, currency = 'VND', decimals = 0): WireAmount {
  return { minor: minor.toString(), currency, decimals };
}

export function wireOf(m: unknown): WireAmount | null {
  if (!m || typeof m !== 'object') return null;
  const rec = m as Record<string, unknown>;
  if (rec.minor === undefined || rec.minor === null) return null;
  return wire(asBigInt(rec.minor), String(rec.currency ?? 'VND'), Number(rec.decimals ?? 0));
}

export function asBigInt(v: unknown): bigint {
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number' && Number.isFinite(v)) return BigInt(Math.trunc(v));
  const s = String(v ?? '0');
  return /^-?\d+$/.test(s) ? BigInt(s) : 0n;
}

export function compact(minor: bigint, currency = 'VND'): string {
  return formatMoney(money(minor, currency), { mode: 'compact' });
}

export function scopeOf(scope: ScopeLike): Scope {
  return { companyIds: scope.companyIds };
}

/** Không còn che số tài khoản — trả về nguyên số đầy đủ. */
export function maskAccount(number: string): string {
  return String(number ?? '');
}

/**
 * Nhãn tài khoản ngân hàng hiển thị trên phiếu / màn duyệt: `BIDV · 105461439723 · TK giải ngân A`.
 * CÓ TÊN TK để phân biệt các TK cùng ngân hàng (cùng quy ước với `bankAccountOptionLabel` phía web).
 */
export function bankAccountLabelOf(a: { bank_name?: unknown; account_number?: unknown; account_name?: unknown }): string {
  const head = [String(a.bank_name ?? '').trim(), maskAccount(String(a.account_number ?? '')).trim()].filter(Boolean).join(' · ');
  const name = String(a.account_name ?? '').trim();
  return [head, name].filter(Boolean).join(' · ');
}

/* ================================================================== *
 * 1. Hàng chờ — APPR-01 / CHI-01 / THU-01 / DASH-01 (dùng chung khung List)
 * ================================================================== */

export interface QueueRow {
  _id: string;
  code: string;
  kind: DocKind;
  kind_label: string;
  company_id: string;
  company_name: string;
  /** Mã công ty (vd "CTA") — cột "Công ty" trên danh sách phiếu. */
  company_code: string;
  department_name: string | null;
  created_by_name: string;
  title: string;
  /** Nội dung phiếu (`purpose`) — cột "Nội dung" ưu tiên hiển thị trường này, fallback `title`. */
  purpose: string;
  status: string;
  status_label: string;
  overdue: boolean;
  waiting_days: number;
  current_owner: string | null;
  owner_name: string | null;
  fast_tracked_by: string | null;
  category_name: string | null;
  /** Tên hiển thị bên nhận/nộp tiền: tên đối tác (v2), hoặc `payee.name` cũ nếu phiếu chưa có đối tác. */
  payee_name: string;
  /** [v2] đối tác theo ID + tên hiện tại, và tag gọn. */
  partner_id: string | null;
  partner_name: string | null;
  tags: { _id: string; name: string; color: string }[];
  amount: WireAmount;
  compact: string;
  planned_date: string;
  /** Ngày tạo hồ sơ (ISO); cột "Ngày tạo" ở màn Thu / Chi. */
  created_at: string | null;
  version: number;
  missing_evidence_count: number;
  href: string;
}

export interface QueueQuery {
  scope: ScopeLike;
  userId: string;
  /** vai trò đang hoạt động — dùng cho bước duyệt chưa gán người (`user_id: null`). */
  role?: Role;
  /**
   * Người gọi có quyền ghi nhận thanh toán (`payment:mark`) → hàng chờ "việc của tôi"
   * gồm thêm phiếu chi đã duyệt xong đang chờ thực thi (bàn kế toán viên/trưởng).
   * CHỈ có tác dụng với chức danh bàn thực thi (`EXECUTOR_ROLES` — KTV/KTT): cấp duyệt như
   * GĐ dù có `payment:mark` vẫn không thấy phiếu đã duyệt trong "Chờ tôi duyệt" — đó là
   * việc của kế toán, không phải việc chờ duyệt của họ (bug: phiếu "Đã duyệt" hiện trên
   * hàng chờ của tài khoản GĐ).
   */
  canPay?: boolean;
  kind?: DocKind;
  status?: string | string[];
  companyId?: string;
  mine?: 'created' | 'to_approve' | 'approved_by_me';
  /**
   * Chia hàng chờ "chờ tôi duyệt" làm hai loại theo thứ tự cấp duyệt (docs/03_screens.md APPR-01):
   * `turn` = bước của tôi là cấp THẤP NHẤT còn chờ (đến lượt tôi ngay); `later` = phiếu CÒN cấp dưới
   * tôi phải duyệt xong mới đến lượt tôi. Bỏ trống = cả hai (hàng chờ + badge như trước).
   */
  awaiting?: 'turn' | 'later';
  from?: string;
  to?: string;
  /**
   * Lọc theo NGÀY TẠO (`created_at`) — một tháng nghiệp vụ `YYYY-MM` (giờ VN). UI danh sách
   * phiếu chỉ cho chọn 6 tháng gần nhất; bỏ trống = mọi tháng.
   */
  createdMonth?: string;
  q?: string;
  /** [v2] lọc theo đối tác (ID). */
  partnerId?: string | null;
  /** [v2] lọc theo tag: phiếu có ÍT NHẤT MỘT trong các tag. */
  tagIds?: string[];
  /** Nội bộ: đối tác / tag khớp ô tìm kiếm `q` (do `queryQueue` nạp trước). */
  qPartnerIds?: string[];
  qTagIds?: string[];
  /**
   * Cài đặt "Duyệt tiền mặt" (ADM-04): các công ty ĐANG BẬT "khoản tiền mặt phải qua KTT duyệt".
   * Chỉ phiếu thu/chi quỹ tiền mặt của công ty KHÔNG có trong danh sách mà chuỗi CÒN SÓT bước Kế
   * toán trưởng đang chờ (snapshot cũ — hồ sơ gửi trước khi tắt cài đặt / chạy lại lỗi) mới bị loại
   * khỏi "Chờ tôi duyệt"; phiếu quỹ tiền mặt bình thường (chuỗi đã bỏ KTT) vào hàng chờ như phiếu
   * thường. null/undefined = không công ty nào bật — xem `cashRequiresKttForMany`; tầng route nạp
   * MỘT lần rồi truyền vào.
   */
  cashKttCompanyIds?: string[] | null;
  overdueOnly?: boolean;
  missingEvidenceOnly?: boolean;
  sort?: string;
  limit: number;
  page?: number;
  /**
   * Thêm tổng `amount.minor` của TOÀN BỘ kết quả (không chỉ trang đang xem) vào phản hồi.
   * Tốn một lượt quét tập khớp lọc (read-only, chỉ lấy trường tiền) nên BẬT CÓ CHỦ ĐÍCH:
   * danh sách phiếu theo swimlane cần con số này cho dòng "N hồ sơ · tổng X" trên tiêu đề khối.
   */
  sum_all_amount?: boolean;
}

const LIST_PROJECTION = {
  code: 1,
  kind: 1,
  company_id: 1,
  department_id: 1,
  created_by: 1,
  status: 1,
  title: 1,
  purpose: 1,
  category_id: 1,
  payee: 1,
  partner_id: 1,
  tag_ids: 1,
  amount: 1,
  planned_date: 1,
  version: 1,
  sla_deadline: 1,
  overdue: 1,
  submitted_at: 1,
  created_at: 1,
  updated_at: 1,
  'approval.steps': 1,
  'evidence.missing': 1,
} as const;

/**
 * Vị từ "bước `$$<v>` là của người gọi": gán thẳng `user_id`, hoặc bước CHƯA gán người mà đúng
 * vai trò đang hoạt động (tài khoản/assignment của cấp duyệt được tạo SAU khi hồ sơ đã gửi).
 *
 * Tên biến `v` phải KHÁC tên biến của `$filter` bọc ngoài: cùng một `$$s` thì `$filter`/`$map` con
 * làm mờ (`shadow`) biến ngoài và kết quả đúng/sai im lặng — bug từng làm "chờ đến lượt tôi duyệt"
 * trả về 0 phiếu.
 */
function stepOwnedBy(v: string, userId: string, role?: Role): Record<string, unknown> {
  return role
    ? {
        $or: [
          { $eq: [{ $toString: { $ifNull: [`$$${v}.user_id`, null] } }, userId] },
          { $and: [{ $eq: [{ $ifNull: [`$$${v}.user_id`, null] }, null] }, { $eq: [`$$${v}.role`, role] }] },
        ],
      }
    : { $eq: [{ $toString: { $ifNull: [`$$${v}.user_id`, null] } }, userId] };
}

/**
 * "Chờ tôi duyệt" chỉ gồm hồ sơ mà bước của người gọi là cấp THẤP NHẤT còn chờ:
 * mọi cấp dưới trong ma trận duyệt của phiếu đó đã duyệt xong. Cấp cao hơn vẫn
 * thấy phiếu ở các danh sách khác (không truyền `mine`) để duyệt nhảy cấp (blueprint §IV).
 *
 * Bước chưa gán người (`user_id: null`) — xảy ra khi tài khoản/assignment của cấp
 * duyệt được tạo SAU khi hồ sơ đã gửi. Khi đó ai đúng vai trò cũng xử lý được.
 *
 * `order` nhỏ nhất lấy bằng `$reduce` + `$min` trên ĐÚNG mảng đã lọc: `$min`/`$map` lồng trong
 * `$filter`/`$expr` có thể trả giá trị sai (đã gặp) — `$reduce` trên biến `$let` là dạng chạy đúng.
 */
function lowestPendingOwnerFilter(userId: string, role?: Role): Record<string, unknown> {
  return {
    $expr: {
      $let: {
        vars: { pending: pendingStepsOf('$approval.steps', 's') },
        in: {
          $let: {
            vars: { lowest: { $reduce: { input: '$$pending', initialValue: Number.MAX_SAFE_INTEGER, in: { $min: ['$$value', '$$this.order'] } } } },
            in: {
              $anyElementTrue: {
                $map: {
                  input: '$$pending',
                  as: 'p',
                  in: { $and: [{ $eq: ['$$p.order', '$$lowest'] }, stepOwnedBy('p', userId, role)] },
                },
              },
            },
          },
        },
      },
    },
  };
}

/** Các bước còn chờ (`current`/`waiting`) của phiếu — mảng đã lọc, dùng làm biến `$let`. */
function pendingStepsOf(input: unknown, alias: string): Record<string, unknown> {
  return { $filter: { input, as: alias, cond: { $in: [`$$${alias}.state`, ['current', 'waiting']] } } };
}

/**
 * Phiếu thu/chi quỹ tiền mặt của công ty CHƯA bật "Duyệt tiền mặt" (ADM-04) mà chuỗi CÒN SÓT bước
 * Kế toán trưởng đang chờ — chỉ xảy ra với hồ sơ snapshot cũ: gửi TRƯỚC khi tắt cài đặt, hoặc lần
 * chạy lại trước đây dựng lại chuỗi thiếu `source` (đã sửa ở `rerun.ts`). Phiếu đó không còn thuộc
 * "Chờ tôi duyệt" của ai (bước KTT không còn hiệu lực theo cài đặt hiện hành) và sẽ được gán lại
 * chuỗi ở lần `rerunPendingApprovals` kế tiếp.
 *
 * ĐIỀU KIỆN QUAN TRỌNG: chỉ loại khi chuỗi còn bước KTT chờ. Phiếu quỹ tiền mặt bình thường (chuỗi
 * đã bỏ KTT theo cài đặt, đang ở bước PGĐ/GĐ/…) KHÔNG bị loại — trước đây loại theo mọi phiếu quỹ
 * tiền mặt khiến phiếu đang chờ PGĐ/GĐ biến mất khỏi "Chờ tôi duyệt" của mọi người (bug PC-2026-00360).
 *
 * `cashKttCompanyIds` = các công ty ĐANG BẬT (đọc MỘT lần ở tầng route bằng `cashRequiresKttForMany`);
 * null/rỗng = không công ty nào bật.
 */
function cashNotRequiringKttFilter(cashKttCompanyIds: readonly string[] | null | undefined): Record<string, unknown> {
  const enabled = (cashKttCompanyIds ?? []).map(String).filter(Boolean);
  return {
    kind: { $in: ['spend', 'income'] },
    'source.fund': { $in: [...CASH_LIKE_ACCOUNT_KINDS] },
    company_id: { $nin: enabled },
    // "sót bước KTT" = vẫn còn bước Kế toán trưởng ở trạng thái chờ (current/waiting) trong chuỗi snapshot.
    'approval.steps': { $elemMatch: { role: 'chief_accountant', state: { $in: ['current', 'waiting'] } } },
  };
}

/**
 * "Chờ ĐẾN lượt tôi duyệt": phiếu mà bước của người gọi còn chờ nhưng CHƯA phải cấp thấp nhất —
 * tức phải qua cấp dưới duyệt xong mới đến lượt. Đây là phần bù của `lowestPendingOwnerFilter`
 * trong cùng tập `anyPendingOwnerFilter`, nên `turn` ∪ `later` đúng bằng tổng "chờ tôi duyệt":
 * mỗi phiếu chỉ nằm ở MỘT trong hai loại.
 *
 * Phiếu quỹ tiền mặt vào "Chờ tôi duyệt" ĐÚNG NHƯ PHIẾU THƯỜNG (không còn đặc cách "mọi cấp thấy
 * ngay khi lập xong") — cài đặt "Duyệt tiền mặt" chỉ quyết định có bước KTT trong chuỗi hay không.
 *
 * `$nor` phải ở cấp TRUY VẤN (không phải trong `$expr`) — nó là toán tử so khớp, không phải biểu thức.
 *
 * Việc thực thi của kế toán (phiếu chi đã duyệt xong, chờ chi) không có bước duyệt nào còn chờ
 * nên không bao giờ rơi vào nhóm này.
 */
function laterPendingOwnerFilter(userId: string, role?: Role): Record<string, unknown> {
  return {
    $and: [anyPendingOwnerFilter(userId, role)],
    $nor: [lowestPendingOwnerFilter(userId, role)],
  };
}

/** Phiếu có ÍT NHẤT MỘT bước của người gọi còn chờ (bất kể cấp). */
function anyPendingOwnerFilter(userId: string, role?: Role): Record<string, unknown> {
  return {
    $expr: {
      $anyElementTrue: {
        $map: { input: pendingStepsOf('$approval.steps', 's'), as: 'q', in: stepOwnedBy('q', userId, role) },
      },
    },
  };
}

/** Phiếu chi đã duyệt xong đang chờ kế toán thực thi (không còn bước duyệt nào). */
function executionQueueFilter(): Record<string, unknown> {
  return { kind: 'spend', status: { $in: [...EXECUTION_STATUSES] } };
}

/**
 * Hàng chờ của người gọi CÓ kèm phiếu chi đã duyệt chờ thực thi hay không:
 * quyền `payment:mark` VÀ chức danh bàn thực thi (KTV/KTT — `EXECUTOR_ROLES` của @fingate/shared).
 * GĐ mặc định có `payment:mark` để ghi thanh toán khi cần, nhưng phiếu "Đã duyệt" là việc của bàn
 * kế toán, KHÔNG phải việc chờ duyệt của họ — trước đây chỉ xét quyền nên phiếu đã duyệt hiện cả
 * trong "Chờ tôi duyệt" của tài khoản GĐ (trái blueprint §IV: hàng chờ chỉ gồm phiếu mà bước của
 * mình là cấp thấp nhất còn chờ).
 */
function seesExecutionQueue(input: Pick<QueueQuery, 'role' | 'canPay'>): boolean {
  return !!input.canPay && isExecutorRole(input.role);
}

/**
 * "Việc ở bàn tôi" = bước duyệt của tôi là cấp thấp nhất còn chờ, + (nếu được chi) phiếu chờ thực thi.
 *
 * `awaiting` (APPR-01 chia 2 tab): `turn` = đúng như trên; `later` = phiếu còn phải qua cấp dưới tôi
 * duyệt xong mới đến lượt tôi (chưa làm được gì — nên KHÔNG kèm phiếu chờ chi); bỏ trống = hợp hai loại
 * (giữ nguyên hành vi cũ của hàng chờ và badge).
 *
 * Cài đặt "Duyệt tiền mặt": (1) phiếu quỹ tiền mặt vào nhóm này đúng như phiếu thường (chỉ cấp thấp
 * nhất còn chờ); (2) chỉ phiếu quỹ tiền mặt còn SÓT bước KTT chờ của công ty CHƯA bật mới bị loại
 * (lưới an toàn cho snapshot cũ — không loại phiếu đã bỏ KTT đúng cài đặt).
 */
function toApproveFilter(
  input: Pick<QueueQuery, 'userId' | 'role' | 'canPay' | 'awaiting' | 'cashKttCompanyIds'>,
): Record<string, unknown> {
  // lưới an toàn: loại phiếu quỹ tiền mặt còn sót bước KTT chờ của công ty chưa bật "qua KTT duyệt"
  const cash = { $nor: [cashNotRequiringKttFilter(input.cashKttCompanyIds)] };
  if (input.awaiting === 'later') {
    return { $and: [laterPendingOwnerFilter(input.userId, input.role), cash] };
  }
  const parts: Record<string, unknown>[] = [lowestPendingOwnerFilter(input.userId, input.role)];
  if (seesExecutionQueue(input)) parts.push(executionQueueFilter());
  const union = parts.length > 1 ? { $or: parts } : parts[0]!;
  return { $and: [union, cash] };
}

function toApproveStatuses(input: Pick<QueueQuery, 'role' | 'canPay' | 'awaiting'>): readonly string[] {
  // `later` chưa tới lượt ai làm được nên không có phiếu chờ thực thi; `turn` / bỏ trống = "việc ở bàn tôi"
  // (chỉ bàn KTV/KTT có `payment:mark` thấy phiếu chi chờ chi — cấp duyệt như GĐ không, xem `seesExecutionQueue`).
  const exec = seesExecutionQueue(input) && input.awaiting !== 'later' ? EXECUTION_STATUSES : [];
  return [...DECISION_STATUSES, ...exec];
}

export function queueFilter(input: QueueQuery): Record<string, unknown> {
  const filter: Record<string, unknown> = {};
  if (input.kind) filter.kind = input.kind;
  if (input.companyId) filter.company_id = input.companyId;
  if (input.status) filter.status = Array.isArray(input.status) ? { $in: input.status } : input.status;
  if (input.overdueOnly) filter.overdue = true;
  if (input.missingEvidenceOnly) filter['evidence.missing.0'] = { $exists: true };
  if (input.mine === 'created') filter.created_by = input.userId;
  if (input.mine === 'to_approve') {
    // gộp bằng `$and` để không đè lên `$or` của ô tìm kiếm (input.q) ở dưới.
    const cond = toApproveFilter(input);
    if ('$or' in cond || '$and' in cond || '$nor' in cond) {
      const and = (filter.$and as Record<string, unknown>[] | undefined) ?? [];
      // điều kiện hàng chờ tự nó là `$and` (lượt tôi duyệt + lưới an toàn "Duyệt tiền mặt") → trải phẳng,
      // tránh `$and` lồng `$and` không cần thiết.
      const nested = cond.$and as Record<string, unknown>[] | undefined;
      if (Object.keys(cond).length === 1 && Array.isArray(nested)) and.push(...nested);
      else and.push(cond);
      filter.$and = and;
    } else {
      Object.assign(filter, cond);
    }
    if (!input.status) filter.status = { $in: toApproveStatuses(input) };
  }
  if (input.mine === 'approved_by_me') {
    filter['approval.steps'] = { $elemMatch: { user_id: input.userId, state: 'done' } };
  }
  if (input.from || input.to) {
    filter.planned_date = {
      ...(input.from ? { $gte: dayStartOf(input.from) } : {}),
      ...(input.to ? { $lte: dayEndOf(input.to) } : {}),
    };
  }
  if (input.createdMonth) {
    // Tháng NGHIỆP VỤ (giờ VN) → khoảng nửa mở trên `created_at` (UTC): 01 00:00 tới 01 tháng sau 00:00.
    const { gte, lt } = monthBoundsUtc(input.createdMonth);
    filter.created_at = { $gte: gte, $lt: lt };
  }
  if (input.partnerId) filter.partner_id = input.partnerId;
  if (input.tagIds && input.tagIds.length) filter.tag_ids = { $in: input.tagIds };
  if (input.q) {
    const rx = { $regex: escapeRegex(input.q), $options: 'i' };
    // tìm theo mã / tiêu đề / NỘI DUNG (cột "Nội dung" hiển thị `purpose`); tên đối tác và tên tag đi qua ID khớp
    const or: Record<string, unknown>[] = [{ code: rx }, { title: rx }, { purpose: rx }];
    if (input.qPartnerIds && input.qPartnerIds.length) or.push({ partner_id: { $in: input.qPartnerIds } });
    if (input.qTagIds && input.qTagIds.length) or.push({ tag_ids: { $in: input.qTagIds } });
    filter.$or = or;
  }
  return filter;
}

/**
 * Đối tác (tên / STK / MST) và tag (tên) khớp ô tìm kiếm, trong phạm vi công ty — để lọc phiếu
 * theo đối tác/tag mà không cần join. Giới hạn 200 bản ghi mỗi loại.
 */
async function searchRefIds(q: string, scope: Scope): Promise<{ qPartnerIds: string[]; qTagIds: string[] }> {
  const rx = { $regex: escapeRegex(q), $options: 'i' };
  const [partners, tags] = await Promise.all([
    Models.Partner.find(withScope(scope, { $or: [{ name: rx }, { account_number: rx }, { tax_code: rx }] }) as never)
      .select({ _id: 1 })
      .limit(200)
      .lean<{ _id: unknown }[]>(),
    Models.Tag.find(withScope(scope, { name: rx }) as never)
      .select({ _id: 1 })
      .limit(200)
      .lean<{ _id: unknown }[]>(),
  ]);
  return { qPartnerIds: partners.map((p) => String(p._id)), qTagIds: tags.map((t) => String(t._id)) };
}

export function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Cột bảng sắp xếp được trên máy chủ (`sort=<trường>` tăng dần, `sort=-<trường>` giảm dần). */
export const QUEUE_SORT_FIELDS = ['code', 'title', 'purpose', 'status', 'amount', 'planned_date', 'created_at', 'waiting'] as const;

const QUEUE_SORT_PATHS: Record<string, string> = {
  code: 'code',
  title: 'title',
  purpose: 'purpose',
  status: 'status',
  amount: 'amount.minor',
  planned_date: 'planned_date',
  created_at: 'created_at',
};

export function sortForQueue(sort?: string): Record<string, 1 | -1> {
  const spec = parseSort(sort, QUEUE_SORT_FIELDS);
  if (spec?.field === 'waiting') {
    // "chờ lâu nhất" (giảm dần) lên đầu = hạn SLA sớm nhất (screens §8.3 APPR-01)
    return spec.dir === -1 ? { sla_deadline: 1, updated_at: 1 } : { sla_deadline: -1, updated_at: -1 };
  }
  if (spec) return { [QUEUE_SORT_PATHS[spec.field]!]: spec.dir };
  return { sla_deadline: 1, updated_at: 1 };
}

/**
 * Hàng tìm của danh sách/hàng chờ: scope + bộ lọc + thứ tự, CHƯA cắt trang.
 * Tách ra để danh sách (skip/limit) và bản xuất Excel (toàn bộ kết quả) dùng chung ĐÚNG
 * một cách dựng filter — file xuất không bao giờ lệch với bảng đang xem.
 */
async function queueFind(input: QueueQuery) {
  const scope = scopeOf(input.scope);
  const search = input.q ? await searchRefIds(input.q, scope) : {};
  const f = withScope(scope, queueFilter({ ...input, ...search }));
  // `_id` là khoá tie-break: các khoá sắp xếp (hạn SLA, số tiền, ngày) không duy nhất, nếu không thì
  // phân trang skip/limit có thể trả trùng hoặc sót hồ sơ giữa các trang.
  let find = Models.Document.find(f as never)
    .select(LIST_PROJECTION as never)
    .sort({ ...sortForQueue(input.sort), _id: 1 });
  // tiêu đề / nội dung tiếng Việt: so sánh theo bảng chữ cái (có dấu); chỉ bật khi sắp theo chữ để các truy vấn khác vẫn dùng index
  const sortField = parseSort(input.sort, QUEUE_SORT_FIELDS)?.field;
  if (sortField === 'title' || sortField === 'purpose') find = find.collation({ locale: 'vi' });
  return { f, find };
}

/**
 * Tổng `amount.minor` của MỌI hồ sơ khớp bộ lọc (không phải chỉ trang đang xem) — cùng đường
 * dựng filter với danh sách nên số luôn khớp bảng; cộng theo minor thuần như `sum(…, 'VND')`
 * của UI (danh sách phiếu thu/chi mặc định một loại tiền). Đọc qua cursor, không nạp cả tập.
 */
async function sumQueueMinor(f: Record<string, unknown>): Promise<bigint> {
  return sumDocumentMinor(Models.Document.find(f as never).select({ 'amount.minor': 1 }).lean().cursor());
}

export async function queryQueue(input: QueueQuery): Promise<{ items: QueueRow[]; total: number; totalMinor?: bigint }> {
  const { f, find } = await queueFind(input);
  const skip = ((input.page ?? 1) - 1) * input.limit;
  const [rows, total, totalMinor] = await Promise.all([
    find.skip(skip).limit(input.limit).lean(),
    Models.Document.countDocuments(f as never),
    input.sum_all_amount ? sumQueueMinor(f) : Promise.resolve(undefined),
  ]);
  const items = await decorateRows(rows as unknown as Record<string, unknown>[]);
  return { items, total, totalMinor };
}

/**
 * MỌI hồ sơ khớp bộ lọc cho bản xuất Excel — không phân trang, giữ đúng thứ tự cột đang chọn.
 * Đọc tối đa `cap + 1` dòng để caller biết danh sách vượt trần mà không nạp cả triệu bản ghi.
 * Không cộng tổng tiền ở đây: file xuất theo quy ước `buildExportSheet` là SỐ THÔ, không dòng TỔNG.
 */
export async function exportQueueRows(
  input: Omit<QueueQuery, 'limit' | 'page'>,
  cap: number,
): Promise<{ items: QueueRow[]; total: number; truncated: boolean }> {
  // `limit` chỉ để khớp kiểu `QueueQuery` — bản xuất KHÔNG phân trang, trần dòng đặt ở `find.limit(cap+1)`
  const { f, find } = await queueFind({ ...input, limit: cap + 1 });
  const [rows, total] = await Promise.all([find.limit(cap + 1).lean(), Models.Document.countDocuments(f as never)]);
  const truncated = rows.length > cap;
  const items = await decorateRows((truncated ? rows.slice(0, cap) : rows) as unknown as Record<string, unknown>[]);
  return { items, total, truncated };
}

interface StepLite {
  order: number;
  role: Role;
  user_id: string | null;
  state: string;
  decided_at?: Date | null;
  fast_tracked?: boolean;
}

async function decorateRows(rows: Record<string, unknown>[]): Promise<QueueRow[]> {
  const companies = await Models.Company.find({}).select({ name: 1, code: 1 }).lean();
  const userIds = [
    ...new Set(rows.map((r) => String(r.created_by ?? '')).concat(rows.map((r) => currentStepOf(r)?.user_id ?? ''))),
  ].filter(Boolean);
  const catIds = rows.map((r) => r.category_id).filter(Boolean) as string[];
  const depIds = rows.map((r) => r.department_id).filter(Boolean) as string[];
  // [v2] đối tác & tag: nạp theo ID, cùng công ty của từng dòng
  const rowCompanies = [...new Set(rows.map((r) => String(r.company_id ?? '')).filter(Boolean))];
  const partnerIds = [...new Set(rows.map((r) => (r.partner_id ? String(r.partner_id) : '')).filter(Boolean))];
  const tagIds = [...new Set(rows.flatMap((r) => ((r.tag_ids ?? []) as unknown[]).map(String)))];
  const [users, categories, departments, partners, tagRows] = await Promise.all([
    userIds.length
      ? Models.User.find({ _id: { $in: userIds } }).select({ display_name: 1, email: 1, status: 1 }).lean()
      : Promise.resolve([]),
    catIds.length ? Models.Category.find({ _id: { $in: catIds } }).select({ name: 1 }).lean() : Promise.resolve([]),
    depIds.length ? Models.Department.find({ _id: { $in: depIds } }).select({ name: 1 }).lean() : Promise.resolve([]),
    partnerIds.length && rowCompanies.length
      ? Models.Partner.find({ _id: { $in: partnerIds }, company_id: { $in: rowCompanies } } as never).select({ name: 1 }).lean<{ _id: unknown; name?: string }[]>()
      : Promise.resolve([] as { _id: unknown; name?: string }[]),
    tagIds.length && rowCompanies.length
      ? Models.Tag.find({ _id: { $in: tagIds }, company_id: { $in: rowCompanies } } as never).select({ name: 1, color: 1 }).lean<{ _id: unknown; name?: string; color?: string }[]>()
      : Promise.resolve([] as { _id: unknown; name?: string; color?: string }[]),
  ]);
  const pname = new Map(partners.map((p) => [String(p._id), String(p.name ?? '')]));
  const tagById = new Map(tagRows.map((t) => [String(t._id), { _id: String(t._id), name: String(t.name ?? ''), color: String(t.color ?? '#64748b') }]));

  const cname = new Map(companies.map((c) => [String(c._id), String(c.name)]));
  const ccode = new Map(companies.map((c) => [String(c._id), String(c.code ?? '')]));
  const uname = new Map(
    (users as { _id: unknown; display_name?: string; email?: string; status?: string }[]).map((u) => [
      String(u._id),
      `${u.display_name ?? u.email ?? '—'}${u.status === 'deactivated' ? ' (đã ngừng hoạt động)' : ''}`,
    ]),
  );
  const catname = new Map((categories as { _id: unknown; name?: string }[]).map((c) => [String(c._id), String(c.name)]));
  const depname = new Map((departments as { _id: unknown; name?: string }[]).map((d) => [String(d._id), String(d.name)]));

  return rows.map((r) => {
    const steps = stepsOf(r);
    const current = currentStepOf(r);
    const early = steps.filter((s) => s.state === 'done' && s.fast_tracked).map((s) => ROLE_LABEL[s.role] ?? s.role);
    const amount = wireOf(r.amount) ?? wire(0n);
    const status = String(r.status ?? 'draft');
    const evidence = r.evidence as { missing?: string[] } | undefined;
    const sla = r.sla_deadline ? new Date(String(r.sla_deadline)) : null;
    const submitted = r.submitted_at ?? r.created_at;
    const partnerId = r.partner_id ? String(r.partner_id) : null;
    const partnerName = partnerId ? (pname.get(partnerId) ?? null) : null;
    return {
      _id: String(r._id),
      code: String(r.code ?? ''),
      kind: String(r.kind ?? 'spend') as DocKind,
      kind_label: DOC_KIND_LABEL[String(r.kind ?? 'spend') as DocKind] ?? '',
      company_id: String(r.company_id ?? ''),
      company_name: cname.get(String(r.company_id ?? '')) ?? '—',
      company_code: ccode.get(String(r.company_id ?? '')) ?? '',
      department_name: r.department_id ? (depname.get(String(r.department_id)) ?? null) : null,
      created_by_name: uname.get(String(r.created_by ?? '')) ?? '—',
      title: String(r.title ?? ''),
      purpose: String(r.purpose ?? ''),
      status,
      status_label: statusLabel(status),
      overdue: Boolean(r.overdue) || (!!sla && sla < new Date() && DECISION_STATUSES.includes(status as never)),
      waiting_days: waitingDays(submitted ? new Date(String(submitted)) : null),
      // phiếu chi đã duyệt xong (không còn bước chờ) → đang ở bàn kế toán chờ thực thi
      current_owner: current
        ? (ROLE_LABEL[current.role] ?? current.role)
        : (EXECUTION_STATUSES as readonly string[]).includes(status)
          ? ROLE_LABEL.staff
          : null,
      owner_name: current?.user_id ? (uname.get(String(current.user_id)) ?? null) : null,
      fast_tracked_by: early.length ? early.join(', ') : null,
      category_name: r.category_id ? (catname.get(String(r.category_id)) ?? null) : null,
      payee_name: partnerName ?? String((r.payee as { name?: string } | undefined)?.name ?? '—'),
      partner_id: partnerId,
      partner_name: partnerName,
      tags: ((r.tag_ids ?? []) as unknown[]).map(String).map((id) => tagById.get(id)).filter((t): t is { _id: string; name: string; color: string } => Boolean(t)),
      amount,
      compact: compact(asBigInt(amount.minor), amount.currency),
      planned_date: String(r.planned_date ?? ''),
      created_at: r.created_at ? new Date(r.created_at as string | Date).toISOString() : null,
      version: Number(r.version ?? 1),
      missing_evidence_count: evidence?.missing?.length ?? 0,
      href: docHref(String(r.kind ?? 'spend'), String(r._id)),
    };
  });
}

function stepsOf(r: Record<string, unknown>): StepLite[] {
  const approval = r.approval as { steps?: StepLite[] } | undefined;
  return approval?.steps ?? [];
}

/** "đang nằm ở bàn của ai" = cấp thấp nhất chưa duyệt (blueprint §IV). */
function currentStepOf(r: Record<string, unknown>): StepLite | null {
  const steps = stepsOf(r).filter((s) => s.state === 'current' || s.state === 'waiting');
  if (!steps.length) return null;
  return steps.sort((a, b) => a.order - b.order)[0] ?? null;
}

const KIND_SEGMENT: Record<string, string> = { spend: 'chi', income: 'thu', rollover: 'dao-han', internal: 'noi-bo' };

export function docHref(kind: string, id: string): string {
  return `/ho-so/${KIND_SEGMENT[kind] ?? kind}/${id}`;
}

/* ================================================================== *
 * 2. Badge & số dư
 * ================================================================== */

/** Cộng `amount.minor` của các hồ sơ (đồng bộ hoặc bất đồng bộ, không nạp hết vào bộ nhớ). */
export async function sumDocumentMinor(
  rows: AsyncIterable<{ amount?: { minor?: unknown } | null }> | Iterable<{ amount?: { minor?: unknown } | null }>,
): Promise<bigint> {
  let total = 0n;
  for await (const r of rows) total += asBigInt(r.amount?.minor ?? 0n);
  return total;
}

export async function awaitingBadge(
  scope: ScopeLike,
  userId: string,
  role?: Role,
  canPay = false,
  /** [v2 §6.2] chỉ đếm phiếu có ÍT NHẤT MỘT trong các tag (rỗng = không lọc). */
  tagIds: string[] = [],
  /** APPR-01: `turn` = đếm đúng phiếu đến lượt tôi duyệt (badge tab); bỏ trống = cả hàng chờ. */
  awaiting?: 'turn' | 'later',
  /**
   * Cài đặt "Duyệt tiền mặt": danh sách công ty đang bật "qua KTT duyệt" (xem `cashRequiresKttForMany`).
   * Bỏ trống = không công ty nào bật. Tầng route nạp sẵn để khỏi đọc Setting ở mỗi lần đếm.
   */
  cashKttCompanyIds: string[] = [],
): Promise<{ count: number; total_minor: bigint }> {
  // Khoá gồm PHẠM VI công ty + danh sách công ty đang bật "Duyệt tiền mặt": số đếm phụ thuộc cả hai,
  // không được dùng chung giữa các phạm vi / giữa hai trạng thái cài đặt.
  const key = badgeCacheKey({ userId, companyIds: scope.companyIds, role, canPay, tagIds, awaiting, cashKttCompanyIds });
  return cacheThrough(key, async () => {
    const f = withScope(scopeOf(scope), {
      ...toApproveFilter({ userId, role, canPay, awaiting, cashKttCompanyIds }),
      status: { $in: toApproveStatuses({ role, canPay, awaiting }) },
      ...(tagIds.length ? { tag_ids: { $in: tagIds } } : {}),
    });
    const count = await Models.Document.countDocuments(f as never);
    // Tổng cộng trên MỌI hồ sơ khớp bộ lọc (cùng điều kiện với số đếm): đọc qua cursor chỉ trường số tiền,
    // không giới hạn số dòng (trước đây `limit(500)` làm tổng thiếu khi có nhiều hơn 500 hồ sơ chờ).
    const total = await sumDocumentMinor(Models.Document.find(f as never).select({ 'amount.minor': 1 }).lean().cursor());
    return { count, total_minor: total };
  });
}

export interface AccountSnapshot {
  account_id: string;
  company_id: string;
  company_name: string;
  company_code: string;
  label: string;
  account_number_masked: string;
  kind: string;
  currency: string;
  is_group: boolean;
  status: string;
  closing: bigint;
  min_balance: bigint;
  breach: boolean;
  stale: boolean;
  balance_date: string | null;
  open_docs: number;
}

/**
 * Số dư = **tính khi đọc từ sổ cái** (`cash_entries`) cho mọi tài khoản trong phạm vi.
 * Cố ý KHÔNG đọc `balances_daily`: đó là bản materialize best-effort, có thể trễ so với
 * sổ cái → màn Ngân hàng lệch với Lịch sử giao dịch. Σ theo `account_id` (không lọc
 * company) để tài khoản Tập đoàn (company_id null, nhận bút toán từ nhiều công ty con)
 * ra đúng số dư ở mọi phạm vi — danh sách account đã được scope trước đó.
 * `includeGroup`: công ty con vẫn thấy tài khoản Tập đoàn (company_id null, is_group)
 * bên cạnh tài khoản của chính mình — CHỈ cho màn danh sách/ngân hàng (BANK-01);
 * picker nguồn tiền của phiếu DÙNG `forCompany` (§VIII — phiếu công ty con không
 * chạm quỹ Tập đoàn).
 * `forCompany`: bộ lọc theo công ty của phiếu — pháp nhân Tập đoàn (isGroup) →
 * chỉ tài khoản Tập đoàn; công ty con → chỉ tài khoản của chính nó.
 */
export async function accountSnapshots(
  scope: ScopeLike,
  opts: { includeClosed?: boolean; includeGroup?: boolean; forCompany?: { id: string; isGroup: boolean } } = {},
): Promise<AccountSnapshot[]> {
  const base = opts.includeClosed ? {} : { status: { $ne: 'closed' } };
  const filter: Record<string, unknown> = opts.forCompany
    ? opts.forCompany.isGroup
      ? { ...base, is_group: true }
      : { ...base, company_id: opts.forCompany.id }
    : scope.companyIds === null
      ? base
      : opts.includeGroup
        ? { ...base, $or: [{ company_id: { $in: scope.companyIds } }, { is_group: true }] }
        : withScope(scopeOf(scope), base);
  const accounts = await Models.BankAccount.find(filter as never)
    .select({ company_id: 1, bank_name: 1, account_number: 1, account_name: 1, kind: 1, currency: 1, min_balance_minor: 1, is_group: 1, status: 1 })
    .lean();
  if (!accounts.length) return [];

  const ids = accounts.map((a) => String(a._id));
  // mongoose 9 aggregate $match KHÔNG cast string → ObjectId: phải tự cast (oid)
  const oidIds = ids.map((i) => oid(i));
  // Số dư hiện có = Σ bút toán thực tế **tính đến hôm nay** (bút toán ngày tương lai không
  // định nghĩa số dư hiện tại). Không lọc company: account_ids đã nằm trong scope rồi.
  const [ledger] = await Promise.all([
    scopedAggregate<{ _id: string; in_minor: unknown; out_minor: unknown; last_date: unknown }>(
      Models.CashEntry,
      { companyIds: null },
      [
        { $match: { account_id: { $in: oidIds as never }, date: { $lte: today() } } },
        {
          $group: {
            _id: '$account_id',
            in_minor: { $sum: { $cond: [{ $eq: ['$direction', 'in'] }, '$amount_minor', 0] } },
            out_minor: { $sum: { $cond: [{ $eq: ['$direction', 'out'] }, '$amount_minor', 0] } },
            last_date: { $max: '$date' },
          },
        },
      ],
    ),
  ]);
  const ledgerBy = new Map(ledger.map((l) => [String(l._id), l]));

  // TK tập đoàn có company_id = null → lọc rỗng để tránh CastError khi tra tên công ty
  const companyIds = [...new Set(accounts.map((a) => (a.company_id ? String(a.company_id) : '')))].filter(Boolean);
  const companies = await Models.Company.find({ _id: { $in: companyIds as never } }).select({ name: 1, code: 1 }).lean();
  const cname = new Map(companies.map((c) => [String(c._id), String(c.name)]));
  const ccode = new Map(companies.map((c) => [String(c._id), String(c.code ?? '')]));
  const groupCompany = await Models.Company.findOne({ is_group: true }).select({ code: 1 }).lean<{ code?: string } | null>();
  const groupCode = String(groupCompany?.code ?? 'GROUP');

  return accounts.map((a) => {
    const lrec = ledgerBy.get(String(a._id));
    const closing = asBigInt(lrec?.in_minor) - asBigInt(lrec?.out_minor);
    const min = asBigInt(a.min_balance_minor ?? 0n);
    const companyId = String(a.company_id ?? '');
    return {
      account_id: String(a._id),
      company_id: companyId,
      company_name: cname.get(companyId) ?? (a.is_group ? 'Tập đoàn' : '—'),
      company_code: a.is_group ? groupCode : (ccode.get(companyId) ?? ''),
      label: bankAccountLabelOf(a),
      account_number_masked: maskAccount(String(a.account_number ?? '')),
      kind: String(a.kind ?? 'bank'),
      currency: String(a.currency ?? 'VND'),
      is_group: Boolean(a.is_group),
      status: String(a.status ?? 'active'),
      closing,
      min_balance: min,
      breach: closing < min,
      // số dư tính trực tiếp từ sổ cái — luôn đồng bộ, không bao giờ "stale"
      stale: false,
      balance_date: lrec?.last_date ? String(lrec.last_date) : null,
      open_docs: 0,
    };
  });
}

/* ================================================================== *
 * 3. RENEW-01 — maturity ladder 4 mức (§X, DS §3.3)
 * ================================================================== */

export interface MaturityRow {
  loan_id: string;
  contract_code: string;
  company_id: string;
  company_name: string;
  /** Ngân hàng cho vay (đối tác) — để link tới trang đối tác. */
  partner_id: string | null;
  bank_name: string;
  outstanding: WireAmount;
  interest_to_due: WireAmount;
  fee_to_due: WireAmount;
  maturity_date: string;
  days_to_due: number;
  need_prepare: WireAmount;
  level: number;
  tone: string;
  label: string;
  rollover: { document_id: string; code: string; status: string; prepared: boolean } | null;
}

export async function maturityLadder(
  scope: ScopeLike,
  opts: { bucket?: string; bankName?: string; horizonDays?: number } = {},
): Promise<MaturityRow[]> {
  const horizon = opts.horizonDays ?? 90;
  const loans = await Models.BankDebt.find(
    withScope(scopeOf(scope), {
      status: { $in: ['active', 'overdue'] },
      maturity_date: { $lte: addDays(today(), horizon) },
    }) as never,
  )
    .select({ company_id: 1, partner_id: 1, bank_name: 1, code: 1, principal_minor: 1, maturity_date: 1, next_due_date: 1, currency: 1, interest_rate: 1 })
    .sort({ maturity_date: 1 })
    .lean();

  const companies = await Models.Company.find({ _id: { $in: [...new Set(loans.map((l) => String(l.company_id)))] } })
    .select({ name: 1 })
    .lean();
  const cname = new Map(companies.map((c) => [String(c._id), String(c.name)]));

  const repaidOf = await settledMapOf('loan', loans.map((l) => String(l._id)), 'principal');

  const loanIds = loans.map((l) => String(l._id));
  const rollovers = loanIds.length
    ? await Models.Document.find({ loan_id: { $in: loanIds as never }, kind: 'rollover' } as never)
        .select({ loan_id: 1, code: 1, status: 1 })
        .lean()
    : [];
  const byLoan = new Map(rollovers.map((r) => [String(r.loan_id), r]));

  const rows: MaturityRow[] = loans.map((l) => {
    // Hạn đáo hạn hợp đồng — không dùng `next_due_date` (bản sao lúc tạo, dễ lệch sau khi sửa hạn).
    const due = String(l.maturity_date || today());
    const days = daysUntil(due);
    const band = maturity(days);
    const principal = asBigInt((l as { principal_minor?: unknown }).principal_minor);
    const repaid = repaidOf.get(String(l._id)) ?? 0n;
    const outstanding = principal - repaid > 0n ? principal - repaid : 0n;
    const rate = parseRate((l as { interest_rate?: string }).interest_rate);
    // Lãi dự kiến còn phải trả từ hôm nay tới kỳ đáo hạn kế tiếp (lãi đơn 365 ngày).
    const interest = simpleInterest(outstanding, rate, Math.max(0, days));
    const fee = 0n;
    const needPrepare = outstanding + interest + fee;
    const ro = byLoan.get(String(l._id));
    return {
      loan_id: String(l._id),
      contract_code: String((l as { code?: unknown }).code ?? ''),
      company_id: String(l.company_id),
      company_name: cname.get(String(l.company_id)) ?? '—',
      partner_id: l.partner_id ? String(l.partner_id) : null,
      bank_name: String(l.bank_name),
      outstanding: wire(outstanding, String(l.currency ?? 'VND')),
      interest_to_due: wire(interest, String(l.currency ?? 'VND')),
      fee_to_due: wire(fee, String(l.currency ?? 'VND')),
      maturity_date: due,
      days_to_due: days,
      need_prepare: wire(needPrepare, String(l.currency ?? 'VND')),
      level: band.level,
      tone: band.tone,
      label: maturityLabel(days),
      rollover: ro
        ? {
            document_id: String(ro._id),
            code: String(ro.code),
            status: String(ro.status),
            prepared: ['approved', 'processing', 'paid'].includes(String(ro.status)),
          }
        : null,
    };
  });

  const positive = rows.filter((r) => asBigInt(r.outstanding.minor) > 0n);
  return filterMaturityRows(positive, opts);
}

/**
 * Lọc bảng đáo hạn theo ngân hàng (chứa chuỗi, không phân biệt hoa thường) và mức đáo hạn (bucket).
 * Tách riêng để một lần `maturityLadder(scope, {})` phục vụ cả bảng lọc lẫn KPI (không dựng lại hai lần).
 */
export function filterMaturityRows(rows: MaturityRow[], opts: { bucket?: string; bankName?: string } = {}): MaturityRow[] {
  const byBank = opts.bankName ? rows.filter((r) => r.bank_name.toLowerCase().includes(opts.bankName!.toLowerCase())) : rows;
  if (!opts.bucket) return byBank;
  const range: Record<string, [number, number]> = { today: [-99_999, 0], '3d': [1, 3], '7d': [4, 7], '30d': [8, 30], later: [31, 99_999] };
  const bounds = range[opts.bucket];
  if (!bounds) return byBank;
  return byBank.filter((r) => r.days_to_due >= bounds[0] && r.days_to_due <= bounds[1]);
}

/* ================================================================== *
 * 4. Decision-pack — 7 câu hỏi, server tính 100% (§9.2, §19.5-1)
 * ================================================================== */

/**
 * Số dư tài khoản ngay TRƯỚC và SAU khi phiếu đã thực thi ghi sổ — cộng dồn sổ cái
 * tới đúng bút toán của phiếu (theo `date` rồi `created_at`). Trả `null` nếu phiếu
 * chưa có bút toán (đồng bộ sổ cái best-effort lỗi, chờ reconcile).
 */
async function balanceAroundExecution(accountId: string, docId: string): Promise<{ before: bigint; after: bigint } | null> {
  const entry = await Models.CashEntry.findOne({ account_id: oid(accountId), document_id: oid(docId), mirror_of: null })
    .select({ date: 1, created_at: 1, direction: 1, amount_minor: 1 })
    .lean<{ date?: string; created_at?: Date; direction?: string; amount_minor?: unknown } | null>();
  if (!entry || !entry.date) return null;

  const rows = await Models.CashEntry.aggregate([
    {
      $match: {
        account_id: oid(accountId),
        $or: [
          { date: { $lt: String(entry.date) } },
          { date: String(entry.date), created_at: { $lte: entry.created_at ?? new Date(0) } },
        ],
      },
    },
    {
      $group: {
        _id: null,
        in_minor: { $sum: { $cond: [{ $eq: ['$direction', 'in'] }, '$amount_minor', 0] } },
        out_minor: { $sum: { $cond: [{ $eq: ['$direction', 'out'] }, '$amount_minor', 0] } },
      },
    },
  ] as never[]);
  const agg = (rows as { in_minor?: unknown; out_minor?: unknown }[])[0];
  const after = asBigInt(agg?.in_minor) - asBigInt(agg?.out_minor);
  const signed = (entry.direction === 'in' ? 1n : -1n) * asBigInt(entry.amount_minor);
  return { before: after - signed, after };
}

/** Trạng thái CHƯA duyệt cuối: R3 (vay để chi) chưa chạy ⇒ khoản giải ngân chưa vào sổ cái. */
const BEFORE_FINAL_APPROVAL_STATUSES: readonly string[] = [...DECISION_STATUSES, 'draft', 'changes_requested'];

/** Tuỳ chọn vay trên phiếu (`options.loan`) — các trường R3 cần. */
interface FundLoanOptionsLike {
  kind?: unknown;
  receive_account_id?: unknown;
  amount_minor?: unknown;
}

/**
 * Tiền giải ngân của khoản vay ĐỂ CHI (R3) sẽ về TK nhận giải ngân TRƯỚC khi phiếu chi được thực thi
 * (v2 §11.5). R3 chạy khi duyệt cuối, nên khi phiếu còn trước duyệt cuối khoản này CHƯA có trong sổ cái
 * ⇒ số dư sau giao dịch của TK nguồn phải cộng thêm khoản này, khi TK nhận giải ngân chính là TK nguồn.
 * Trả 0 khi không áp dụng: không phải phiếu chi vay để chi, TK nhận khác TK nguồn, hoặc đã duyệt cuối
 * (R3 đã ghi sổ — tránh đếm trùng). Số tiền vay theo đúng quy tắc R3; số tiền sai ⇒ R3 lỗi ⇒ 0.
 */
export function pendingFundingInflowOf(doc: Record<string, unknown>, sourceAccountId: string | null): bigint {
  if (doc.kind !== 'spend' || !sourceAccountId) return 0n;
  if (!BEFORE_FINAL_APPROVAL_STATUSES.includes(String(doc.status))) return 0n;
  const loan = (doc.options as { loan?: FundLoanOptionsLike | null } | null | undefined)?.loan;
  if (!loan || loan.kind !== 'fund' || !loan.receive_account_id) return 0n;
  if (String(loan.receive_account_id) !== sourceAccountId) return 0n;
  const finalMinor = asBigInt(wireOf(doc.amount)?.minor);
  try {
    return resolveLoanAmount({
      requested: loan.amount_minor === null || loan.amount_minor === undefined ? null : asBigInt(loan.amount_minor),
      originalMinor: submittedAmountOf((doc.history as HistoryLike[] | null | undefined) ?? null) ?? finalMinor,
      finalMinor,
    }).amount;
  } catch {
    return 0n;
  }
}

/** Phiếu thu giải ngân do R3 sinh cho phiếu chi này — có ⇒ R3 đã tới bước tạo phiếu thu (tiền đã / đang ghi sổ). */
async function fundingReceiptExists(sourceDocId: string): Promise<boolean> {
  const row = await Models.Document.findOne({
    kind: 'income',
    'origin.kind': 'automation',
    'origin.rule_code': 'R3',
    'origin.source_document_id': oid(sourceDocId),
  } as never)
    .select({ _id: 1 })
    .lean<{ _id: unknown } | null>();
  return row !== null;
}

/**
 * Như `pendingFundingInflowOf`, nhưng chỉ khi khoản giải ngân còn CHƯA vào sổ: quy tắc R3 đang bật cho công ty
 * của phiếu (tắt ⇒ không có giải ngân tự động) và R3 chưa sinh phiếu thu cho phiếu này. Đã có phiếu thu ⇒ tiền đã
 * ghi sổ (hoặc đã bị đảo), không cộng thêm — phòng khi phiếu đã duyệt cuối quay lại trạng thái trước duyệt cuối.
 */
export async function pendingFundingInflowFor(doc: Record<string, unknown>, sourceAccountId: string | null): Promise<bigint> {
  const amount = pendingFundingInflowOf(doc, sourceAccountId);
  if (amount <= 0n) return 0n;
  const rule = await findRuleByCode('R3');
  if (rule?.enabled !== true || !isRuleEnabledFor(rule, String(doc.company_id))) return 0n;
  return (await fundingReceiptExists(String(doc._id))) ? 0n : amount;
}

/**
 * "Quỹ" của phiếu để hiển thị ở gói quyết định (q5). Ưu tiên loại tài khoản nguồn: tài khoản Quỹ phụ (`fund`)
 * luôn hiện đúng nhãn Quỹ phụ kể cả khi `source.fund` lưu `cash`; ngược lại giữ nhãn đã lưu, thiếu ⇒ `bank`.
 */
export function fundKindOf(stored: unknown, accountKind: unknown): FundKind {
  if (accountKind === 'fund') return 'fund';
  return stored === 'cash' || stored === 'fund' || stored === 'bank' ? stored : 'bank';
}

/**
 * Gói quyết định (7 câu hỏi, §9.2). `sourceAccountId`: TK đang chọn ở cấp duyệt (đổi TK khi duyệt) — q5/q6 tính theo
 * TK này, không theo TK đã lưu trên phiếu. Phiếu đã thực thi (paid) luôn dùng TK đã ghi sổ.
 * Người gọi phải đã kiểm TK thuộc công ty của phiếu (route decision-pack).
 */
export async function decisionPack(
  doc: Record<string, unknown>,
  canReadTax: boolean,
  opts: { sourceAccountId?: string | null } = {},
): Promise<Record<string, unknown>> {
  const amount = wireOf(doc.amount) ?? wire(0n);
  const minor = asBigInt(amount.minor);
  const evidence = (doc.evidence ?? {}) as { required?: string[]; present?: string[]; missing?: string[] };
  const source = (doc.source ?? {}) as { fund?: string; account_id?: string | null; group_account_id?: string | null; group_managed?: boolean };
  const accountId = opts.sourceAccountId && doc.status !== 'paid' ? String(opts.sourceAccountId) : source.account_id ? String(source.account_id) : null;

  const [account, balanceNow, category, department, budget, partner] = await Promise.all([
    accountId
      ? Models.BankAccount.findById(accountId).select({ bank_name: 1, account_number: 1, account_name: 1, min_balance_minor: 1, kind: 1 }).lean()
      : Promise.resolve(null),
    accountId
      ? bookedBalance(accountId, today())
      : Promise.resolve(0n),
    doc.category_id ? Models.Category.findById(String(doc.category_id)).select({ name: 1 }).lean() : Promise.resolve(null),
    doc.department_id ? Models.Department.findById(String(doc.department_id)).select({ name: 1 }).lean() : Promise.resolve(null),
    (doc.budget as { budget_id?: string | null } | undefined)?.budget_id
      ? Models.Budget.findById(String((doc.budget as { budget_id: string }).budget_id)).select({ label: 1, limit_minor: 1, period: 1, period_start: 1 }).lean()
      : Promise.resolve(null),
    // [v2] đối tác sống theo ID (trong công ty của phiếu)
    doc.partner_id
      ? Models.Partner.findOne({ _id: String(doc.partner_id), company_id: String(doc.company_id) } as never)
          .select({ name: 1, tax_code: 1, bank_name: 1 })
          .lean<{ name?: string; tax_code?: string | null; bank_name?: string | null } | null>()
      : Promise.resolve(null),
  ]);

  const minBalance = asBigInt(account?.min_balance_minor ?? 0n);
  // phiếu thu CỘNG tiền, phiếu chi / chuyển nội bộ TRỪ tiền vào tài khoản nguồn
  const isInflow = doc.kind === 'income';
  const delta = isInflow ? minor : -minor;
  // Số dư tại thời điểm TRƯỚC và SAU thực thi: phiếu đã ghi sổ (`paid`) → lấy đúng
  // bút toán trong sổ cái; còn lại → số dư sổ hiện tại + giải ngân vay để chi sắp về TK nguồn
  // (chưa vào sổ tới duyệt cuối — §11.5) + dự kiến sau thực thi.
  const pendingIn = await pendingFundingInflowFor(doc, accountId);
  let balanceBefore = balanceNow;
  let after = balanceNow + pendingIn + delta;
  if (doc.status === 'paid' && accountId) {
    const around = await balanceAroundExecution(accountId, String(doc._id));
    if (around) {
      balanceBefore = around.before;
      after = around.after;
    } else {
      // chưa có bút toán (đồng bộ sổ cái best-effort lỗi) → suy từ số dư hiện tại
      balanceBefore = balanceNow - delta;
      after = balanceNow;
    }
  }
  const payee = (doc.payee ?? {}) as { name?: string; tax_code?: string | null; is_internal?: boolean; bank_name?: string | null };
  const contract = (doc.contract ?? {}) as { code?: string | null; value?: unknown };
  const limit = asBigInt(budget?.limit_minor ?? 0n);
  const used = budget ? await budgetUsed(String(budget._id)) : 0n;
  const approval = (doc.approval ?? {}) as { matrix_label?: string | null };
  // nội bộ: có đích chuyển (theo ID), hoặc phiếu thu do R1 sinh từ chuyển nội bộ (không còn cờ payee v1)
  const internal =
    Boolean((doc.transfer_target as { company_id?: unknown } | null | undefined)?.company_id ?? (doc.target as { company_id?: unknown } | null | undefined)?.company_id) ||
    (doc.origin as { rule_code?: string | null } | null | undefined)?.rule_code === 'R1' ||
    Boolean(payee.is_internal);

  return {
    document_id: String(doc._id),
    code: String(doc.code ?? ''),
    q1_payee: {
      name: partner?.name ? String(partner.name) : (payee.name ?? (internal ? 'Chuyển nội bộ' : '—')),
      tax_code: canReadTax ? (partner ? (partner.tax_code ?? null) : (payee.tax_code ?? null)) : null,
      is_internal: internal,
      bank: partner ? (partner.bank_name ?? null) : (payee.bank_name ?? null),
    },
    q2_amount: { amount, amount_usd: null, fx_rate: (doc.fx as { rate?: string } | undefined)?.rate ?? null },
    q3_purpose: {
      text: String(doc.purpose ?? doc.title ?? ''),
      category: category?.name ? String(category.name) : null,
      department: department?.name ? String(department.name) : null,
    },
    q4_basis: {
      contract_code: contract.code ?? null,
      contract_value: wireOf(contract.value),
    },
    q5_source: {
      fund: fundKindOf(source.fund, account?.kind),
      account_label: account ? bankAccountLabelOf(account) : 'Tiền mặt',
      group_account_label: source.group_account_id ? 'Tài khoản Tập đoàn' : null,
      group_managed: Boolean(source.group_managed),
    },
    q6_impact: {
      balance_before: wire(balanceBefore, amount.currency),
      balance_after: wire(after, amount.currency),
      min_balance: wire(minBalance, amount.currency),
      breach: !isInflow && after < minBalance,
    },
    q7_plan: {
      in_plan: (doc.budget as { in_plan?: boolean } | undefined)?.in_plan !== false,
      budget_line: budget?.label ? String(budget.label) : null,
      used: budget ? wire(used) : null,
      limit: budget ? wire(limit) : null,
      percent: limit > 0n ? Number((used * 10_000n) / limit) / 100 : null,
      period: budget ? `${budget.period} từ ${budget.period_start}` : null,
    },
    evidence: {
      required: evidence.required ?? [],
      present: evidence.present ?? [],
      missing: evidence.missing ?? [],
    },
    matrix_label: approval.matrix_label ?? 'Quy trình mặc định',
  };
}

async function budgetUsed(budgetId: string): Promise<bigint> {
  const rows = await scopedAggregate<{ total: unknown }>(Models.Document, { companyIds: null }, [
    { $match: { 'budget.budget_id': oid(budgetId) as never, kind: 'spend', status: { $in: [...PLANNED_FLOW_STATUSES] } } },
    { $group: { _id: null, total: { $sum: '$amount.minor' } } },
  ]);
  return asBigInt(rows[0]?.total ?? 0n);
}

/* ================================================================== *
 * 5. Forecast (§XV) — đọc balances_daily + planned_date của hồ sơ
 * ================================================================== */

export interface ForecastRow {
  date: string;
  weekday: string;
  opening: WireAmount;
  inflow: WireAmount;
  outflow: WireAmount;
  net: WireAmount;
  closing: WireAmount;
  min_balance: WireAmount;
  breach: boolean;
}

export async function forecast(
  scope: ScopeLike,
  opts: { horizon?: number; from?: string } = {},
): Promise<{ rows: ForecastRow[]; totals: Record<string, WireAmount>; first_breach_date: string | null; shortfall_by_company: { company_id: string; company_name: string; date: string; amount: WireAmount }[] }> {
  const horizon = opts.horizon ?? 30;
  const from = opts.from ?? today();
  const to = addDays(from, horizon);

  const [opening, flows, thresholdRows, perCompany] = await Promise.all([
    scopedAggregate<{ _id: string; closing: unknown }>(Models.BalanceDaily, scopeOf(scope), [
      { $match: { date: { $lte: from } } },
      { $sort: { date: -1 } },
      { $group: { _id: '$account_id', closing: { $first: '$closing_minor' } } },
    ]),
    scopedAggregate<{ _id: { date: string; kind: string }; total: unknown }>(Models.Document, scopeOf(scope), [
      { $match: { planned_date: { $gte: dayStartOf(from), $lte: dayEndOf(to) }, status: { $in: [...PLANNED_FLOW_STATUSES] } } },
      { $group: { _id: { date: { $substr: ['$planned_date', 0, 10] }, kind: '$kind' }, total: { $sum: '$amount.minor' } } },
    ]),
    Models.Company.find(scope.companyIds === null ? {} : { _id: { $in: scope.companyIds as never } }).select({ name: 1, min_balance_minor: 1 }).lean(),
    scopedAggregate<{ _id: string; closing: unknown }>(Models.BalanceDaily, scopeOf(scope), [
      { $match: { date: { $lte: from } } },
      { $sort: { date: -1 } },
      { $group: { _id: '$company_id', closing: { $first: '$closing_minor' } } },
    ]),
  ]);

  const start = opening.reduce((a, o) => a + asBigInt(o.closing), 0n);
  const threshold = thresholdRows.reduce((a, c) => a + asBigInt(c.min_balance_minor), 0n);
  const byDate = new Map<string, { in: bigint; out: bigint }>();
  for (const f of flows) {
    const date = String(f._id.date);
    const cur = byDate.get(date) ?? { in: 0n, out: 0n };
    if (f._id.kind === 'income') cur.in += asBigInt(f.total);
    else cur.out += asBigInt(f.total);
    byDate.set(date, cur);
  }

  const rows: ForecastRow[] = [];
  let running = start;
  let firstBreach: string | null = null;
  for (let i = 0; i <= horizon; i++) {
    const date = addDays(from, i);
    const f = byDate.get(date) ?? { in: 0n, out: 0n };
    const openingDay = running;
    running = openingDay + f.in - f.out;
    const breach = running < threshold;
    if (breach && !firstBreach) firstBreach = date;
    rows.push({
      date,
      weekday: weekdayVi(date),
      opening: wire(openingDay),
      inflow: wire(f.in),
      outflow: wire(f.out),
      net: wire(f.in - f.out),
      closing: wire(running),
      min_balance: wire(threshold),
      breach,
    });
  }

  const totalIn = rows.reduce((a, r) => a + asBigInt(r.inflow.minor), 0n);
  const totalOut = rows.reduce((a, r) => a + asBigInt(r.outflow.minor), 0n);
  const minClosing = rows.reduce((min, r) => (asBigInt(r.closing.minor) < min ? asBigInt(r.closing.minor) : min), running);

  // "Công ty B có khả năng thiếu 5 tỷ ngày 12/09" — bản tin §XIV
  const shortfalls: { company_id: string; company_name: string; date: string; amount: WireAmount }[] = [];
  const cmin = new Map(thresholdRows.map((c) => [String(c._id), asBigInt(c.min_balance_minor)]));
  const cname = new Map(thresholdRows.map((c) => [String(c._id), String(c.name)]));
  for (const p of perCompany) {
    const min = cmin.get(String(p._id)) ?? 0n;
    const closing = asBigInt(p.closing);
    if (closing < min) {
      shortfalls.push({ company_id: String(p._id), company_name: cname.get(String(p._id)) ?? '—', date: from, amount: wire(min - closing) });
    }
  }

  return {
    rows,
    totals: { inflow: wire(totalIn), outflow: wire(totalOut), net: wire(totalIn - totalOut), min_closing: wire(minClosing) },
    first_breach_date: firstBreach,
    shortfall_by_company: shortfalls,
  };
}

const WEEKDAYS = ['CN', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7'];
export function weekdayVi(iso: string): string {
  return WEEKDAYS[new Date(`${iso}T00:00:00Z`).getUTCDay()] ?? '';
}

/* ================================================================== *
 * 5b. CASH-01 — lịch sử dòng tiền từ sổ cái `cash_entries`
 * (thực thu/chi đã dịch chuyển; scope ép ở đầu mọi query)
 * ================================================================== */

/** Số ngày của các kỳ "theo ngày" (7/30/90). */
const CASHFLOW_DAYS: Partial<Record<CashflowPeriod, number>> = { '7d': 7, '30d': 30, '90d': 90 };
/** Số tháng của các kỳ "theo tháng" (6m/1y/2y). */
const CASHFLOW_MONTHS: Partial<Record<CashflowPeriod, number>> = { '6m': 6, '1y': 12, '2y': 24 };

export type CashflowGranularity = 'day' | 'month';

export interface CashflowPoint {
  /** `YYYY-MM-DD` (theo ngày) hoặc `YYYY-MM` (theo tháng). */
  bucket: string;
  inflow: WireAmount;
  outflow: WireAmount;
  net: WireAmount;
  /** luỹ kế dòng tiền thuần trong kỳ (0 tại mốc đầu). */
  cumulative: WireAmount;
}

export interface CashflowLane {
  key: string;
  label: string;
  sub_label: string | null;
  company_id: string | null;
  account_id: string | null;
  points: CashflowPoint[];
  total_inflow: WireAmount;
  total_outflow: WireAmount;
  total_net: WireAmount;
}

export interface CashflowHistoryResult {
  period: CashflowPeriod;
  group: CashflowGroup;
  granularity: CashflowGranularity;
  from: string;
  to: string;
  buckets: string[];
  lanes: CashflowLane[];
  totals: { inflow: WireAmount; outflow: WireAmount; net: WireAmount };
  scope_label: string;
}

/** `count` ngày gần nhất (tăng dần) — gồm cả hôm nay. */
function lastDays(count: number): { from: string; to: string; buckets: string[] } {
  const to = today();
  const from = addDays(to, -(count - 1));
  return { from, to, buckets: Array.from({ length: count }, (_, i) => addDays(from, i)) };
}

/** `count` tháng gần nhất (tăng dần) — gồm cả tháng hiện tại. */
function lastMonths(count: number): { from: string; to: string; buckets: string[] } {
  const [y, m] = today().split('-').map(Number) as [number, number];
  const buckets: string[] = [];
  for (let i = count - 1; i >= 0; i--) buckets.push(new Date(Date.UTC(y, m - 1 - i, 1)).toISOString().slice(0, 7));
  return { from: `${buckets[0]}-01`, to: dayEndOf(today()), buckets };
}

export async function cashflowHistory(
  scope: ScopeLike,
  opts: { period?: CashflowPeriod; group?: CashflowGroup; from?: string; to?: string } = {},
): Promise<CashflowHistoryResult> {
  const period = opts.period ?? '1y';
  const group = opts.group ?? 'none';
  const days = CASHFLOW_DAYS[period];
  const granularity: CashflowGranularity = days ? 'day' : 'month';
  const range = days ? lastDays(days) : lastMonths(CASHFLOW_MONTHS[period] ?? 12);
  const { buckets } = range;
  const from = opts.from ?? range.from;
  const to = opts.to ?? range.to;
  const bucketExpr = granularity === 'day' ? '$date' : { $substr: ['$date', 0, 7] };

  const rows = await scopedAggregate<{
    _id: { bucket: string; company_id: unknown; account_id: unknown };
    in_minor: unknown;
    out_minor: unknown;
  }>(Models.CashEntry, scopeOf(scope), [
    { $match: { date: { $gte: from, $lte: to } } },
    {
      $group: {
        _id: { bucket: bucketExpr, company_id: '$company_id', account_id: '$account_id' },
        in_minor: { $sum: { $cond: [{ $eq: ['$direction', 'in'] }, '$amount_minor', 0] } },
        out_minor: { $sum: { $cond: [{ $eq: ['$direction', 'out'] }, '$amount_minor', 0] } },
      },
    },
  ]);

  const companyIds = [...new Set(rows.map((r) => String(r._id.company_id)))];
  const accountIds = [...new Set(rows.map((r) => String(r._id.account_id)))];
  const companies = companyIds.length
    ? await Models.Company.find({ _id: { $in: companyIds as never } })
        .select({ name: 1 })
        .lean<{ _id: unknown; name?: string }[]>()
    : [];
  const accounts = accountIds.length
    ? await Models.BankAccount.find({ _id: { $in: accountIds as never } })
        .select({ bank_name: 1, account_number: 1, company_id: 1 })
        .lean<{ _id: unknown; bank_name?: string; account_number?: string; company_id?: unknown }[]>()
    : [];
  const cname = new Map(companies.map((c) => [String(c._id), String(c.name ?? '—')]));
  const amap = new Map(accounts.map((a) => [String(a._id), a]));

  interface LaneAcc {
    key: string;
    label: string;
    sub_label: string | null;
    company_id: string | null;
    account_id: string | null;
    byBucket: Map<string, { in: bigint; out: bigint }>;
  }
  const lanes = new Map<string, LaneAcc>();
  const fresh = (l: LaneAcc): LaneAcc => {
    lanes.set(l.key, l);
    return l;
  };

  for (const r of rows) {
    let lane: LaneAcc;
    if (group === 'none') {
      lane = lanes.get('all') ?? fresh({ key: 'all', label: 'Toàn phạm vi', sub_label: null, company_id: null, account_id: null, byBucket: new Map() });
    } else if (group === 'company') {
      const cid = String(r._id.company_id);
      lane = lanes.get(`c:${cid}`) ?? fresh({ key: `c:${cid}`, label: cname.get(cid) ?? '—', sub_label: null, company_id: cid, account_id: null, byBucket: new Map() });
    } else {
      const aid = String(r._id.account_id);
      const existing = lanes.get(`a:${aid}`);
      if (existing) {
        lane = existing;
      } else {
        const a = amap.get(aid);
        const cid = a?.company_id ? String(a.company_id) : null;
        lane = fresh({
          key: `a:${aid}`,
          label: a ? `${a.bank_name ?? '—'} · ${a.account_number ?? ''}` : '—',
          sub_label: cid ? cname.get(cid) ?? null : null,
          company_id: cid,
          account_id: aid,
          byBucket: new Map(),
        });
      }
    }
    const bucket = String(r._id.bucket);
    const cur = lane.byBucket.get(bucket) ?? { in: 0n, out: 0n };
    cur.in += asBigInt(r.in_minor);
    cur.out += asBigInt(r.out_minor);
    lane.byBucket.set(bucket, cur);
  }

  const toLane = (l: LaneAcc): CashflowLane => {
    let cumulative = 0n;
    const points = buckets.map((bucket) => {
      const v = l.byBucket.get(bucket) ?? { in: 0n, out: 0n };
      cumulative += v.in - v.out;
      return { bucket, inflow: wire(v.in), outflow: wire(v.out), net: wire(v.in - v.out), cumulative: wire(cumulative) };
    });
    const totalIn = points.reduce((a, p) => a + asBigInt(p.inflow.minor), 0n);
    const totalOut = points.reduce((a, p) => a + asBigInt(p.outflow.minor), 0n);
    return {
      key: l.key,
      label: l.label,
      sub_label: l.sub_label,
      company_id: l.company_id,
      account_id: l.account_id,
      points,
      total_inflow: wire(totalIn),
      total_outflow: wire(totalOut),
      total_net: wire(totalIn - totalOut),
    };
  };

  const outLanes = [...lanes.values()]
    .map(toLane)
    .sort((a, b) => {
      const av = asBigInt(a.total_inflow.minor) + asBigInt(a.total_outflow.minor);
      const bv = asBigInt(b.total_inflow.minor) + asBigInt(b.total_outflow.minor);
      return av < bv ? 1 : av > bv ? -1 : 0;
    });

  const totalIn = outLanes.reduce((a, l) => a + asBigInt(l.total_inflow.minor), 0n);
  const totalOut = outLanes.reduce((a, l) => a + asBigInt(l.total_outflow.minor), 0n);
  const scope_label =
    scope.companyIds === null
      ? 'Toàn tập đoàn'
      : (await Models.Company.find({ _id: { $in: scope.companyIds as never } })
          .select({ name: 1 })
          .lean<{ name?: string }[]>()).map((c) => String(c.name ?? '—')).join(' · ') || '—';

  return {
    period,
    group,
    granularity,
    from,
    to,
    buckets,
    lanes: outLanes,
    totals: { inflow: wire(totalIn), outflow: wire(totalOut), net: wire(totalIn - totalOut) },
    scope_label,
  };
}

/* ================================================================== *
 * 6. DASH-01 — overview: MỘT endpoint gộp, Promise.all, ETag ở route (§8.3)
 * ================================================================== */

/**
 * [v2 §6.2] `tagIds` lọc các số liệu THEO PHIẾU: dự kiến thu/chi hôm nay, chờ tôi duyệt (KPI, hàng chờ,
 * cảnh báo) và thiếu chứng từ. Tiền hiện có, dự báo, công nợ, vay NH và đáo hạn không gắn tag nên luôn
 * tính theo toàn phạm vi (màn hình ghi chú điều này cho người dùng).
 */
export async function dashboardOverview(scope: ScopeLike, userId: string, role?: Role, canPay = false, tagIds: string[] = []): Promise<Record<string, unknown>> {
  const scopeKey = scope.companyIds === null ? 'all' : scope.companyIds.join(',');
  // Cài đặt "Duyệt tiền mặt" đọc MỘT lần ở đây, dùng chung cho badge + hàng chờ trong overview.
  const cashKttCompanyIds = await cashKttIdsForScope(scope);
  return cacheThrough(
    `overview:${userId}:${role ?? ''}:${scopeKey}:${today()}:${canPay ? 'pay' : ''}${tagFilterSuffix(tagIds)}${cashKttCacheSuffix(cashKttCompanyIds)}`,
    () => buildOverview(scope, userId, role, canPay, tagIds, cashKttCompanyIds),
    20_000,
  );
}

/**
 * Danh sách công ty ĐANG bật "khoản tiền mặt phải qua KTT duyệt" trong phạm vi (ADM-04).
 * Dùng CHUNG cho `queryQueue` / `awaitingBadge` để mỗi request chỉ đọc Setting một lần.
 */
export async function cashKttIdsForScope(scope: ScopeLike): Promise<string[]> {
  const companyIds =
    scope.companyIds ??
    (await Models.Company.find({}).select({ _id: 1 }).lean()).map((c) => String(c._id));
  const map = await cashRequiresKttForMany(companyIds);
  return [...map.entries()].filter(([, on]) => on).map(([id]) => id);
}

/** Mảnh khoá cache cho cài đặt "Duyệt tiền mặt" — cùng tập công ty luôn cho cùng chuỗi. */
function cashKttCacheSuffix(ids: readonly string[]): string {
  return ids.length ? `:cash=${[...new Set(ids)].sort().join(',')}` : '';
}

async function buildOverview(
  scope: ScopeLike,
  userId: string,
  role?: Role,
  canPay = false,
  tagIds: string[] = [],
  cashKttCompanyIds: string[] = [],
): Promise<Record<string, unknown>> {
  const day = today();
  const [accounts, awaiting, queue, income, spend, overdue, maturities, missing, unread] = await Promise.all([
    accountSnapshots(scope),
    awaitingBadge(scope, userId, role, canPay, tagIds, undefined, cashKttCompanyIds),
    queryQueue({ scope, userId, role, canPay, mine: 'to_approve', limit: 8, sort: '-waiting', tagIds, cashKttCompanyIds }),
    sumByDateAndKind(scope, 'income', day, tagIds),
    sumByDateAndKind(scope, 'spend', day, tagIds),
    overdueReceivable(scope),
    maturityLadder(scope, { horizonDays: 30 }),
    scopedCount(Models.Document, scopeOf(scope), {
      'evidence.missing.0': { $exists: true },
      status: { $in: [...OPEN_STATUSES] },
      ...(tagIds.length ? { tag_ids: { $in: tagIds } } : {}),
    }),
    Models.Notification.countDocuments({ user_id: userId, read_at: null }).exec(),
  ]);

  const cashTotal = accounts.reduce((a, x) => a + x.closing, 0n);
  // "Tiền mặt đang có" gồm cả Quỹ phụ (`fund`): tiền thật, hoạt động giống quỹ tiền mặt.
  // Nhờ vậy "tiền ngân hàng" = tổng − quỹ không bị đội lên bởi tiền trong Quỹ phụ.
  const cashOnHand = accounts.filter((a) => isCashLikeAccountKind(a.kind)).reduce((a, x) => a + x.closing, 0n);
  const bankMoney = cashTotal - cashOnHand;
  const debt = await sumOutstanding(scope);
  const matToday = maturities.filter((m) => m.days_to_due <= 0).reduce((a, m) => a + asBigInt(m.outstanding.minor), 0n);
  const mat3 = maturities.filter((m) => m.days_to_due <= 3).reduce((a, m) => a + asBigInt(m.outstanding.minor), 0n);
  const mat7 = maturities.filter((m) => m.days_to_due <= 7).reduce((a, m) => a + asBigInt(m.outstanding.minor), 0n);
  const mat30 = maturities.reduce((a, m) => a + asBigInt(m.outstanding.minor), 0n);
  const awaitingTotal = awaiting.total_minor;

  const exceptions = buildExceptions({
    awaitingCount: awaiting.count,
    awaitingTotal,
    matToday,
    mat7,
    mat7Count: maturities.filter((m) => m.days_to_due <= 7).length,
    overdueCount: overdue.count,
    overdueTotal: overdue.total,
    missing,
    breachAccounts: accounts.filter((a) => a.breach).slice(0, 3),
  });


  return {
    scope: {
      all: scope.companyIds === null,
      company_ids: scope.companyIds ?? [],
      company_names: await namesForScope(scope),
    },
    business_date: day,
    generated_at: new Date().toISOString(),
    stale: false,
    partial_companies: [...new Set(accounts.filter((a) => a.stale).map((a) => ({ company_id: a.company_id, name: a.company_name, last_balance_date: a.balance_date })))],
    kpi: {
      cash_total: {
        label: 'Tổng tiền hiện có',
        amount: wire(cashTotal),
        compact: formatMoney(money(cashTotal), { mode: 'kpi' }),
        breakdown: [
          { label: 'Tiền mặt', amount: wire(cashOnHand), compact: compact(cashOnHand) },
          { label: 'Tiền ngân hàng', amount: wire(bankMoney), compact: compact(bankMoney) },
        ],
        delta_percent: null,
        as_of: new Date().toISOString(),
      },
      income_today: {
        label: 'Dự kiến thu hôm nay',
        amount: wire(income),
        compact: formatMoney(money(income), { mode: 'kpi' }),
        breakdown: [],
        delta_percent: null,
        as_of: new Date().toISOString(),
      },
      spend_today: {
        label: 'Cần chi hôm nay',
        amount: wire(spend),
        compact: formatMoney(money(spend), { mode: 'kpi' }),
        breakdown: [],
        delta_percent: null,
        as_of: new Date().toISOString(),
      },
      awaiting_me: {
        label: 'Chờ tôi duyệt',
        amount: wire(awaitingTotal),
        compact: formatMoney(money(awaitingTotal), { mode: 'kpi' }),
        breakdown: [{ label: `${awaiting.count} khoản`, amount: wire(awaitingTotal), compact: compact(awaitingTotal) }],
        delta_percent: null,
        as_of: new Date().toISOString(),
      },
    },
    bank: {
      debt_total: wire(debt),
      maturity_today: wire(matToday),
      maturity_3d: wire(mat3),
      maturity_7d: wire(mat7),
      maturity_30d: wire(mat30),
      by_bank: [], // theo đối tác: xem reports/dashboard.ts (bank_by_partner)
    },
    exceptions: exceptions.slice(0, 6),
    awaiting_me_rows: queue.items.map((r) => ({
      document_id: r._id,
      code: r.code,
      kind: r.kind,
      company_name: r.company_name,
      title: r.title,
      amount: r.amount,
      compact: r.compact,
      created_by_name: r.created_by_name,
      status: r.status,
      waiting_days: r.waiting_days,
      next_role_label: r.current_owner,
      overdue: r.overdue,
      href: r.href,
    })),
    forecast: null,
    receivable_overdue: wire(overdue.total),
    payable_due: wire(await sumPayableDue(scope)),
    counts: {
      awaiting_me: awaiting.count,
      overdue_receivable: overdue.count,
      maturity_7d_count: maturities.filter((m) => m.days_to_due <= 7).length,
      missing_evidence: missing,
      notifications_unread: unread,
    },
  };
}

function buildExceptions(input: {
  awaitingCount: number;
  awaitingTotal: bigint;
  matToday: bigint;
  mat7: bigint;
  mat7Count: number;
  overdueCount: number;
  overdueTotal: bigint;
  missing: number;
  breachAccounts: AccountSnapshot[];
}): Record<string, unknown>[] {
  const items: Record<string, unknown>[] = [];
  if (input.matToday > 0n) {
    items.push({ id: 'mat-today', severity: 3, tone: 'danger', glyph: '⛔', text: 'Đáo hạn hôm nay', amount: wire(input.matToday), compact: compact(input.matToday), href: '/ngan-hang/dao-han', cta: 'Xem' });
  }
  for (const a of input.breachAccounts) {
    items.push({
      id: `breach-${a.account_id}`,
      severity: 3,
      tone: 'danger',
      glyph: '⛔',
      text: `${a.label} dưới ngưỡng tối thiểu`,
      amount: wire(a.closing),
      compact: compact(a.closing),
      href: `/ngan-hang/taikhoan/${a.account_id}`,
      cta: 'Xem',
    });
  }
  if (input.awaitingCount > 0) {
    items.push({
      id: 'awaiting',
      severity: 2,
      tone: 'warning',
      glyph: '⚠',
      text: `${input.awaitingCount} khoản đang chờ bạn duyệt`,
      amount: wire(input.awaitingTotal),
      compact: compact(input.awaitingTotal),
      href: '/cho-toi-duyet',
      cta: 'Duyệt',
    });
  }
  if (input.mat7Count > 0) {
    items.push({
      id: 'mat-7',
      severity: 2,
      tone: 'warning',
      glyph: '⚠',
      text: `${input.mat7Count} khoản đáo hạn trong 7 ngày tới`,
      amount: wire(input.mat7),
      compact: compact(input.mat7),
      href: '/ngan-hang/dao-han',
      cta: 'Xem',
    });
  }
  if (input.overdueCount > 0) {
    items.push({
      id: 'receivable',
      severity: 1,
      tone: 'info',
      glyph: '●',
      text: `${input.overdueCount} khoản phải thu quá hạn`,
      amount: wire(input.overdueTotal),
      compact: compact(input.overdueTotal),
      href: '/thu/qua-han',
      cta: 'Đôn đốc',
    });
  }
  if (input.missing > 0) {
    items.push({ id: 'evidence', severity: 1, tone: 'attention', glyph: '▲', text: `${input.missing} hồ sơ thiếu chứng từ`, amount: null, compact: null, href: '/can-xu-ly', cta: 'Bổ sung' });
  }
  return items.sort((a, b) => Number(b.severity) - Number(a.severity));
}

async function sumByDateAndKind(scope: ScopeLike, kind: DocKind, date: string, tagIds: string[] = []): Promise<bigint> {
  const rows = await scopedAggregate<{ total: unknown }>(Models.Document, scopeOf(scope), [
    {
      $match: {
        kind,
        planned_date: { $gte: dayStartOf(date), $lte: dayEndOf(date) },
        status: { $in: [...PLANNED_FLOW_STATUSES] },
        // aggregate không tự ép chuỗi → ObjectId (xem scopeFilter trong lib/mongo.ts)
        ...(tagIds.length ? { tag_ids: { $in: tagIds.map((t) => oid(t)) } } : {}),
      },
    },
    { $group: { _id: null, total: { $sum: '$amount.minor' } } },
  ]);
  return asBigInt(rows[0]?.total ?? 0n);
}

/**
 * Đã cấn trừ (công nợ, `amount`) / đã trả gốc (khoản vay, `principal`) theo đối tượng — chỉ phiếu ĐÃ paid,
 * đọc `business_links` (v2).
 */
async function settledMapOf(kind: 'debt' | 'loan', ids: string[], part: 'amount' | 'principal'): Promise<Map<string, bigint>> {
  const targets = ids.map((id) => ({ id }));
  const rows = kind === 'debt' ? await loadDebtSettlements(targets) : await loadLoanSettlements(targets);
  const out = new Map<string, bigint>();
  for (const [id, list] of groupSettlements(rows)) out.set(id, executedSum(list, part));
  return out;
}

async function overdueReceivable(scope: ScopeLike): Promise<{ count: number; total: bigint }> {
  const rows = await Models.DebtVoucher.find(withScope(scopeOf(scope), { side: 'debit', due_date: { $lt: today() } }) as never)
    .select({ value_minor: 1 })
    .limit(500)
    .lean();
  const settledOf = await settledMapOf('debt', rows.map((r) => String(r._id)), 'amount');
  let count = 0;
  let total = 0n;
  for (const r of rows) {
    const remaining = asBigInt((r as { value_minor?: unknown }).value_minor) - (settledOf.get(String(r._id)) ?? 0n);
    if (remaining > 0n) {
      count += 1;
      total += remaining;
    }
  }
  return { count, total };
}

async function sumOutstanding(scope: ScopeLike): Promise<bigint> {
  const debts = await Models.BankDebt.find(withScope(scopeOf(scope), { status: { $in: ['active', 'overdue'] } }) as never)
    .select({ principal_minor: 1 })
    .lean();
  const repaidOf = await settledMapOf('loan', debts.map((d) => String(d._id)), 'principal');
  let total = 0n;
  for (const d of debts) {
    const principal = asBigInt((d as { principal_minor?: unknown }).principal_minor);
    const repaid = repaidOf.get(String(d._id)) ?? 0n;
    total += principal - repaid > 0n ? principal - repaid : 0n;
  }
  return total;
}

async function sumPayableDue(scope: ScopeLike): Promise<bigint> {
  const rows = await Models.DebtVoucher.find(
    withScope(scopeOf(scope), { side: 'credit', due_date: { $lte: addDays(today(), 7) } }) as never,
  )
    .select({ value_minor: 1 })
    .lean();
  const settledOf = await settledMapOf('debt', rows.map((d) => String(d._id)), 'amount');
  let total = 0n;
  for (const d of rows) {
    const value = asBigInt((d as { value_minor?: unknown }).value_minor);
    const settled = settledOf.get(String(d._id)) ?? 0n;
    const remaining = value - settled;
    if (remaining > 0n) total += remaining;
  }
  return total;
}

async function namesForScope(scope: ScopeLike): Promise<string[]> {
  if (scope.companyIds === null) {
    const all = await Models.Company.find({ status: 'active' }).select({ name: 1 }).lean();
    return ['Tất cả công ty', ...all.map((c) => String(c.name))];
  }
  const cs = await Models.Company.find({ _id: { $in: scope.companyIds as never } }).select({ name: 1 }).lean();
  return cs.map((c) => String(c.name));
}

export { wire as toWire };
