/**
 * Khung "List + FilterBar + Table" (screens §21) dùng cho:
 * APPR-01 Chờ tôi duyệt (/queue) · APPR-02 · APPR-03 · CHI-01/04/07 · THU-01/04.
 *
 * URL là state của danh sách: /chi?status=pending.gd&q=ABC&sort=-created_at — deep-link từ notification
 * mở đúng hồ sơ và QUAY LẠI vẫn giữ bộ lọc (?from=). Bộ lọc v2: `partner_id` (đối tác) và `tag_ids`
 * (CSV, phiếu có ÍT NHẤT MỘT tag) — với danh sách phiếu và hàng chờ (`source === 'documents' | 'queue'`).
 * Bộ lọc `created_month` (chỉ danh sách phiếu): NGÀY TẠO theo TỪNG THÁNG, đúng 6 tháng gần nhất —
 * chỉ cho chọn select theo tháng, không chọn ngày lẻ.
 * Bulk bar hiển thị TỔNG TIỀN tính qua shared `sum()` (BigInt minor units, không Number()).
 */

import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { Badge, Select, type TableColumnsType } from 'antd';
import {
  STATUS_KEYS,
  daysBetween,
  formatMoney,
  isDeadlinePast,
  money,
  moneyFromWire,
  partnerLabelOf,
  statusLabel,
  sum,
  today,
} from '@fingate/shared';
import { useAwaitingTurnCount, useDocuments, useProcessed, useQueue, type DocListFilters, type QueueFilters } from '../app/queries.ts';
import { ApiRequestError, downloadGet } from '../app/api.ts';
import { onSortChange, withServerSort } from '../app/table-sort.ts';
import type { QueueRow } from '../app/types.ts';
import { FgButton, FgCheckbox, FgDateTime, FgMoneyStack, FgSelect, FgStatusChip, FgText } from '../components/primitives.tsx';
import { FgEmptyState, FgPagination, FgSkeletonTable, FgTable, FgTabs, useIsCardView } from '../components/uitk.tsx';
import { FgPageHeader } from '../components/shell.tsx';
import { FgQuery, useDebounced, useToast } from '../components/pagekit.tsx';
import { SCOPE_ALL, useAuth, useUi } from '../app/store.tsx';
import { OwnerLine } from '../components/finance.tsx';
import { TagFilter } from '../components/tag-input.tsx';
import { usePartner, usePartnerList } from '../app/v2/partners.ts';
// import type { DocTagRef } from '../app/v2/documents.ts';
import { BulkApproveModal } from './approve-modal.tsx';

const STATUS_OPTIONS = [
  { value: '', label: 'Mọi trạng thái' },
  ...STATUS_KEYS.filter((k) => k !== 'overdue').map((k) => ({ value: k, label: statusLabel(k) })),
];

/** Cột sắp xếp được trên máy chủ (khoá cột = tên trường `sort` của API). */
const SORTABLE_COLUMNS = ['code', 'title', 'purpose', 'status', 'amount', 'waiting', 'planned_date', 'created_at'] as const;
const DEFAULT_SORT = '-waiting';
/** Mới tạo nhất lên đầu — mặc định của danh sách phiếu Thu/Chi (THU-01/04, CHI-01/04/07) và màn "Tôi đã duyệt". */
const NEWEST_FIRST_SORT = '-created_at';
const PROCESSED_DEFAULT_SORT = NEWEST_FIRST_SORT;

/** Dạng thẻ (di động) không có tiêu đề cột để bấm → giữ ô chọn sắp xếp. */
const SORTS = [
  { value: '-waiting', label: 'Chờ lâu nhất' },
  { value: '-amount', label: 'Số tiền lớn nhất' },
  { value: '-planned_date', label: 'Hạn thanh toán gần nhất' },
  { value: '-created_at', label: 'Mới tạo trước' },
];

const MINE_OPTIONS = [
  { value: '', label: 'Mọi hồ sơ' },
  { value: 'created', label: 'Do tôi tạo' },
  { value: 'to_approve', label: 'Chờ tôi duyệt' },
  // APPR-01 · tab "Chờ đến lượt tôi duyệt": phiếu CHƯA duyệt, còn phải qua cấp dưới tôi duyệt xong
  { value: 'waiting_turn', label: 'Chờ đến lượt tôi duyệt' },
  { value: 'approved_by_me', label: 'Tôi đã duyệt' },
];

/**
 * Bộ lọc NGÀY TẠO chỉ cho chọn theo TỪNG THÁNG — đúng 6 tháng gần nhất (mới nhất trước),
 * không cho chọn ngày lẻ. Giá trị trên URL là `YYYY-MM` (giờ VN); server đổi thành khoảng
 * nửa mở trên `created_at` (UTC) nên phiếu tạo 23:30 ngày cuối tháng vẫn thuộc tháng đó.
 */
const CREATED_MONTH_COUNT = 6;

/** `2026-12` → `Tháng 12/2026`. */
export const createdMonthLabel = (month: string): string => `Tháng ${month.slice(5, 7)}/${month.slice(0, 4)}`;

/**
 * 6 tháng gần nhất tính từ hôm nay (VN), MỚI NHẤT TRƯỚC. Hàm thuần (nhận mốc tham chiếu)
 * để test được — không đọc đồng hồ máy bên trong.
 */
export function recentMonthOptions(count = CREATED_MONTH_COUNT, refIso: string = today()): { value: string; label: string }[] {
  // đánh số tháng tuyệt đối (năm*12 + tháng-1) để trừ tháng mà không phải xử lý chuyển năm thủ công
  const base = Number(refIso.slice(0, 4)) * 12 + Number(refIso.slice(5, 7)) - 1;
  return Array.from({ length: count }, (_x, i) => {
    const idx = base - i;
    const month = `${Math.floor(idx / 12)}-${String((idx % 12) + 1).padStart(2, '0')}`;
    return { value: month, label: createdMonthLabel(month) };
  });
}

/** `?created_month=2026-09` — chỉ nhận `YYYY-MM`, giá trị rác trên URL bị bỏ qua. */
const parseMonthParam = (value: string): string => (/^\d{4}-(0[1-9]|1[0-2])$/.test(value) ? value : '');

/** Cỡ trang bảng tài chính: 20/50/100 (docs/02_design_system.md §7.21), không cuộn vô hạn. */
const PAGE_SIZES = [20, 50, 100];
const DEFAULT_PAGE_SIZE = 50;

/**
 * Mọi bước đang chờ duyệt (`pending.*`). Danh sách chờ duyệt phải gồm CẢ các bước: cấp cao hơn vẫn thấy
 * phiếu của cấp dưới (duyệt vượt cấp, docs/01_Blueprint.md). API so khớp đúng từng trạng thái trong mảng.
 */
export const PENDING_APPROVAL_STATUSES: string[] = ['pending.ktt', 'pending.pgd', 'pending.gd', 'pending.ptg', 'pending.chairman'];

/**
 * Một khối swimlane: nhãn khối + các TRẠNG THÁI thuộc khối. Mỗi khối là một bảng độc lập
 * (query `/documents?status=…` riêng → sort theo cột và phân trang riêng).
 */
export interface Swimlane {
  key: string;
  title: string;
  statuses: string[];
}

/** CHI-01 — swimlane màn Chi: "đã duyệt chờ chi" lên đầu cho kế toán thực thi. */
const SPEND_LANES: Swimlane[] = [
  { key: 'cho-chi', title: 'Đã duyệt — chờ chi', statuses: ['approved', 'processing'] },
  { key: 'cho-duyet', title: 'Đang chờ duyệt', statuses: PENDING_APPROVAL_STATUSES },
  { key: 'nhap', title: 'Nháp / cần bổ sung / từ chối', statuses: ['draft', 'changes_requested', 'rejected'] },
  { key: 'da-chi', title: 'Đã chi', statuses: ['paid'] },
  { key: 'khac', title: 'Hủy / hết hiệu lực', statuses: ['cancelled', 'expired', 'overdue'] },
];

/** THU-01 — swimlane màn Thu: "đã duyệt chờ thu" lên đầu cho kế toán thực hiện. */
const INCOME_LANES = [
  { key: 'cho-thu', title: 'Đã duyệt — chờ thu', statuses: ['approved', 'processing'] },
  { key: 'cho-duyet', title: 'Đang chờ duyệt', statuses: PENDING_APPROVAL_STATUSES },
  { key: 'nhap', title: 'Nháp / cần bổ sung / từ chối', statuses: ['draft', 'changes_requested', 'rejected'] },
  { key: 'da-thu', title: 'Đã thu', statuses: ['paid'] },
  { key: 'khac', title: 'Hủy / hết hiệu lực', statuses: ['cancelled', 'expired', 'overdue'] },
];

/** Tag trong một ô: tối đa 2 chip, phần còn lại thành "+N". */
// function TagList({ tags }: { tags: DocTagRef[] }): ReactNode {
//   // bỏ mục null/thiếu (phản hồi cũ): một mục hỏng không được làm sập cả danh sách
//   const list = tags.filter((t): t is DocTagRef => !!t);
//   if (!list.length) return <FgText style="caption" color="muted">—</FgText>;
//   const shown = list.slice(0, 2);
//   return (
//     <span style={{ display: 'inline-flex', flexWrap: 'wrap', gap: 4, maxWidth: '100%' }}>
//       {shown.map((t) => (
//         <TagChip key={t._id} name={t.name} color={t.color} />
//       ))}
//       {list.length > shown.length ? <FgText style="caption" color="muted">+{list.length - shown.length}</FgText> : null}
//     </span>
//   );
// }

export function useDocColumns(showCreatedAt = false): TableColumnsType<QueueRow> {
  // "Gọn gàng": cột dựng ở đây nên cờ đọc ở đây (không phải màn hình gọi hook).
  const { neat } = useUi();
  return useMemo(
    () =>
      [
        {
          title: 'Mã / loại',
          dataIndex: 'code',
          key: 'code',
          width: "8%",
          minWidth: "120px",
          render: (_v: unknown, r: QueueRow) => {
            // "Gọn gàng": bỏ dòng "loại phiếu" (kind_label); dòng ⚡ duyệt-before là thông tin riêng, giữ khi còn nó.
            const hint = r.fast_tracked_by ? `⚡ Đã duyệt trước bởi ${r.fast_tracked_by}` : '';
            const caption = neat ? hint : r.kind_label + (hint ? ` · ${hint}` : '');
            return (
              <div>
                <Link to={deepLink(r)} className="fg-link" style={{ fontWeight: 500 }}>
                  {r.code}
                </Link>
                {/* "Gọn gàng": caption (chỉ còn ⚡ duyệt-before) nối cùng dòng, không <br> */}
                {caption ? (neat ? <> · <FgText style="caption" color="muted">{caption}</FgText></> : <><br /><FgText style="caption" color="muted">{caption}</FgText></>) : null}
              </div>
            );
          },
        },
        {
          title: 'Công ty',
          key: 'company',
          width: "4%",
          minWidth: "70px",
          // hiển thị theo MÃ công ty (CTA, …) — gọn, phân biệt được giữa các công ty
          render: (_v: unknown, r: QueueRow) => <FgText style="bodyS">{r.company_code || r.company_name || '—'}</FgText>,
        },
        {
          // "Nội dung" = NỘI DUNG PHIẾU (`purpose`, câu 3 của 7); phiếu cũ/thiếu → fallback `title`.
          // Sắp xếp theo đúng thứ tự hiển thị: `sort=purpose` (trường `title` vẫn dùng được cho API cũ).
          title: 'Nội dung',
          dataIndex: 'purpose',
          key: 'purpose',
          ellipsis: true,
          minWidth: 30,
          render: (_v: unknown, r: QueueRow) => {
            const text = r.purpose || r.title;
            const warn = r.missing_evidence_count ? `⚠ thiếu ${r.missing_evidence_count} chứng từ` : '';
            const warnLine = warn ? (
              <FgText style="caption" color="muted">
                <span style={{ color: 'var(--fg-status-attention-text)' }}>{warn}</span>
              </FgText>
            ) : null;
            return (
              <div title={text}>
                <FgText style="bodyS">{text}</FgText>
                {/* công ty đã chuyển sang cột "Công ty" — phần còn lại chỉ còn cảnh báo chứng từ.
                    "Gọn gàng": cảnh báo nối cùng dòng (không còn <br>) để ô đúng một dòng. */}
                {warnLine ? (neat ? <> · {warnLine}</> : <><br />{warnLine}</>) : null}
              </div>
            );
          },
        },
        {
          title: 'Đối tác',
          key: 'partner',
          ellipsis: true,
          minWidth: 30,
          render: (_v: unknown, r: QueueRow) => (
            <FgText style="bodyS">
              {r.partner_id ? (
                <Link to={`/doi-tac/${r.partner_id}`} className="fg-link">
                  {r.partner_name ?? r.payee_name}
                </Link>
              ) : (
                (r.partner_name ?? r.payee_name)
              )}
            </FgText>
          ),
        },
        // {
        //   title: 'Tag',
        //   key: 'tags',
        //   render: (_v: unknown, r: QueueRow) => <TagList tags={r.tags ?? []} />,
        // },
        {
          title: 'Số tiền',
          dataIndex: 'amount',
          key: 'amount',
          align: 'right',
          width: "8%",
          minWidth: "110px",
          render: (_v: unknown, r: QueueRow) => <FgMoneyStack value={moneyFromWire(r.amount)} emphasis />,
        },
        {
          title: 'Trạng thái',
          dataIndex: 'status',
          key: 'status',
          width: "4%",
          minWidth: "110px",
          // "Gọn gàng": chip "! Quá hạn" là tín hiệu phụ, trạng thái + hạn ngày đã nói lên việc đó.
          render: (_v: unknown, r: QueueRow) => <FgStatusChip status={r.status} overdue={!neat && r.overdue} waitingDays={r.waiting_days} />,
        },
        {
          title: 'Bàn xử lý',
          key: 'waiting',
          width: "8%",
          minWidth: 100,
          render: (_v: unknown, r: QueueRow) =>
            r.current_owner ? (
              // "Gọn gàng": bỏ vế "· đã chờ N ngày" — bàn xử lý vẫn hiện, chỉ bớt chi tiết phụ.
              <OwnerLine owner={r.owner_name ?? r.current_owner} roleLabel={r.current_owner} waitingDays={neat ? 0 : r.waiting_days} />
            ) : (
              <FgText style="caption" color="muted">
                —
              </FgText>
            ),
        },
        {
          title: 'Hạn thanh toán',
          dataIndex: 'planned_date',
          key: 'planned_date',
          align: 'right',
          width: "4%",
          minWidth: 90,
          render: (v: string, r: QueueRow) => {
            const late = isDeadlinePast(v) && !['paid', 'cancelled', 'rejected'].includes(r.status);
            return (
              <span style={{ display: 'inline-flex', flexDirection: 'column', alignItems: 'flex-end', gap: 4 }}>
                <FgDateTime value={v} />
                {/* "Gọn gàng": bỏ chip "Quá hạn" — bản thân ngày hạn trễ đã tự nói. */}
                {!neat && late ? (
                  <span className="fg-chip" style={{ borderColor: 'var(--fg-status-danger-border)', color: 'var(--fg-status-danger-text)', background: 'var(--fg-status-danger-bg)' }}>
                    Quá hạn
                  </span>
                ) : null}
              </span>
            );
          },
        },
        ...(showCreatedAt
          ? [
              {
                title: 'Ngày tạo',
                dataIndex: 'created_at',
                key: 'created_at',
                align: 'right',
                width: "4%",
                minWidth: 90,
                render: (v: string | null | undefined) => <FgDateTime value={v} />,
              },
            ]
          : []),
      ] as TableColumnsType<QueueRow>,
    [showCreatedAt, neat],
  );
}

/** giữ bộ lọc nguồn trong URL khi mở hồ sơ (DoD deep-link). */
function deepLink(r: QueueRow): string {
  const from = encodeURIComponent(window.location.pathname + window.location.search);
  return `${r.href}?from=${from}`;
}

/** `tag_ids` trên URL: chuỗi CSV → mảng ID (bỏ rỗng). */
const parseTagParam = (value: string): string[] => value.split(',').map((s) => s.trim()).filter(Boolean);

/**
 * Lọc theo đối tác (v2 §5.2 "Bộ lọc danh sách"): tìm theo tên / STK / MST qua danh bạ. Phạm vi "Toàn tập
 * đoàn": hiện thêm tên công ty để phân biệt đối tác trùng tên. Đối tác đã ngừng giao dịch vẫn lọc được.
 */
function PartnerFilter({ value, onChange }: { value: string; onChange: (id: string) => void }): ReactNode {
  const { scope } = useAuth();
  const [search, setSearch] = useState('');
  const q = useDebounced(search.trim(), 300);
  const list = usePartnerList({ q: q || undefined, limit: 50 });
  const picked = usePartner(value || null);
  const multiCompany = scope === SCOPE_ALL;
  const label = (p: { name: string; company_name?: string | null; status?: string }): string =>
    `${partnerLabelOf(p, multiCompany)}${p.status === 'inactive' ? ' (ngừng)' : ''}`;
  const options: { value: string; label: string }[] = (list.data?.items ?? []).map((p) => ({ value: p._id, label: label(p) }));
  // đối tác đang lọc nhưng ngoài kết quả tìm → vẫn hiện nhãn
  if (value && picked.data && !options.some((o) => o.value === value)) options.unshift({ value, label: label(picked.data) });
  return (
    <Select
      aria-label="Lọc theo đối tác"
      showSearch
      allowClear
      filterOption={false}
      onSearch={setSearch}
      value={value || undefined}
      onChange={(v: string | undefined) => onChange(v ?? '')}
      options={options}
      placeholder="Lọc theo đối tác"
      loading={list.isFetching}
      style={{ minWidth: 200, maxWidth: 280 }}
    />
  );
}

/**
 * Tab của hàng chờ "Chờ tôi duyệt" (APPR-01): `turn` = phiếu đến lượt tôi duyệt NGAY,
 * `later` = phiếu còn phải qua cấp dưới tôi duyệt xong mới tới lượt tôi.
 */
type ApprovalTab = 'turn' | 'later';

export interface DocListConfig {
  title: string;
  source: 'queue' | 'documents' | 'processed';
  fixed?: Partial<DocListFilters>;
  /** chọn nhiều + duyệt hàng loạt (APPR-01). */
  bulk?: boolean;
  createHref?: string;
  createLabel?: string;
  /** thêm cột "Ngày tạo" (màn Thu / Chi). */
  showCreatedAt?: boolean;
  /**
   * Thứ tự mặc định khi URL/`fixed` không chọn cột nào. Mặc định `'-waiting'` (chờ lâu nhất);
   * danh sách phiếu Thu/Chi dùng `NEWEST_FIRST_SORT` = phiếu mới tạo nhất lên đầu.
   */
  defaultSort?: string;
  /**
   * Chế độ swimlane: nhóm hồ sơ theo trạng thái thành các khối, khối đầu hiển thị trên
   * cùng (vd màn Chi: "Đã duyệt — chờ chi" lên đầu cho kế toán). Bỏ lọc trạng thái.
   * MỖI KHỐI là một bảng ĐỘC LẬP — sắp xếp theo cột riêng, phân trang riêng (bằng hoặc
   * dưới cỡ trang mặc định thì ẩn phân trang). Bộ lọc chung vẫn nằm trên URL.
   */
  swimlanes?: Swimlane[];
  /**
   * APPR-01 — chia hàng chờ thành 2 tab theo thứ tự cấp duyệt (docs/03_screens.md):
   * "Chờ tôi duyệt" (đến lượt tôi ngay, badge = số phiếu) và "Chờ đến lượt tôi duyệt"
   * (còn phải qua cấp dưới duyệt xong). Chỉ để lại ô tìm, đối tác, tag.
   */
  approvalTabs?: boolean;
}

/**
 * Thanh lọc của danh sách dùng chung (một hàng trên màn lớn, tự xuống dòng khi hẹp).
 * Trên mobile (≤767px) các ô lọc xếp thành 2 cột đều nhau — xem `.fg-filterbar-2col`
 * trong styles.css; ô nào cần chiếm trọn hàng thì gắn `fg-filterbar-span`.
 */
function FilterBar({ children }: { children: ReactNode }): ReactNode {
  return (
    <div className="fg-filterbar fg-filterbar-2col" style={{ flexWrap: 'wrap', alignItems: 'center' }}>
      {children}
    </div>
  );
}

/**
 * Xuất Excel ĐÚNG bảng này: cùng bộ lọc chung của màn (kind, ô tìm, đối tác, tag, phạm vi,
 * `overdue_only`), trạng thái của khối và THỨ TỰ theo cột đang chọn trên khối — server bỏ phân
 * trang nên file gồm mọi hồ sơ khớp lọc (không chỉ trang đang xem).
 *
 * Tách thành hàm thuần để test được hợp đồng "không kèm `page`/`limit`, sort là của khối":
 * nếu lẫn hai tham số đó, file sẽ chỉ có đúng một trang thay vì toàn bộ kết quả.
 */
export function laneExportQuery(filters: DocListFilters, lane: Swimlane, sort: string): Record<string, string | string[] | undefined> {
  return {
    kind: filters.kind,
    status: lane.statuses,
    mine: filters.mine,
    awaiting: filters.awaiting,
    q: filters.q,
    partner_id: filters.partner_id,
    tag_ids: filters.tag_ids,
    // bộ lọc THÁNG TẠO của màn cũng phải đi theo file Excel — nếu thiếu, file rộng hơn bảng đang xem
    created_month: filters.created_month,
    overdue_only: filters.overdue_only,
    missing_evidence: filters.missing_evidence,
    sort,
  };
}

/**
 * MỘT khối swimlane = một BẢNG ĐỘC LẬP: query riêng theo `statuses` của khối (`/documents?status=…`),
 * sort theo cột RIÊNG và phân trang RIÊNG (state trong bộ nhớ — các khối không ảnh hưởng nhau).
 * Ẩn phân trang khi số hồ sơ vừa trong một trang (mặc định 50 dòng).
 * Tiêu đề khối: trái = tên + tổng tiền MỌI kết quả · giữa = số hồ sơ · phải = nút ⤓ Excel.
 */
function SwimlaneBlock({
  lane,
  filters,
  columns,
  defaultSort,
  onStatus,
}: {
  lane: Swimlane;
  filters: DocListFilters;
  columns: TableColumnsType<QueueRow>;
  /** Thứ tự mặc định của màn (mũi tên trên tiêu đề cột + giá trị khi người dùng bỏ sắp xếp). */
  defaultSort: string;
  onStatus: (key: string, st: { loading: boolean; total: number }) => void;
}): ReactNode {
  const navigate = useNavigate();
  const { message } = useToast();
  const [sort, setSort] = useState<string>(defaultSort);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<number>(DEFAULT_PAGE_SIZE);
  const [exporting, setExporting] = useState(false);
  const query = useDocuments({ ...filters, status: lane.statuses, sort, page, limit: pageSize });
  const rows = query.data?.items ?? [];
  const total = query.data?.total ?? 0;

  // báo trạng thái cho bảng điều khiển (ẩn/hiện khối, empty state toàn màn) — không đếm lại query
  useEffect(() => {
    onStatus(lane.key, { loading: query.isPending, total });
  }, [lane.key, query.isPending, total, onStatus]);

  // đổi sort hoặc đổi bộ lọc chung ⇒ tập dữ liệu đổi, về trang 1 kẻo rơi vào trang trống
  const filterSig = JSON.stringify([filters.q, filters.mine, filters.partner_id, filters.tag_ids, filters.created_month, filters.awaiting, filters.overdue_only]);
  useEffect(() => {
    setPage(1);
  }, [sort, filterSig]);
  // dữ liệu mỏng đi (phiếu vừa được xử lý) mà đang đứng trang cuối ⇒ tự về trang 1
  useEffect(() => {
    if (page > 1 && query.data && rows.length === 0 && total > 0) setPage(1);
  }, [query.data, rows.length, total, page]);

  const cols = useMemo(() => withServerSort(columns, SORTABLE_COLUMNS, sort, defaultSort), [columns, sort, defaultSort]);

  /** Bộ lọc + cột sắp xếp của file Excel — xem `laneExportQuery`. */
  const exportQuery = useMemo(() => laneExportQuery(filters, lane, sort), [filters, lane, sort]);
  const onExport = async (): Promise<void> => {
    setExporting(true);
    try {
      await downloadGet('/documents/export', exportQuery, `ho-so-${lane.key}-${today()}.xlsx`);
      message.success('Đang tải Excel…');
    } catch (e) {
      // server giữ quyền quyết định: vượt trần dòng → nói rõ nên thu hẹp bộ lọc ở đâu
      message.error(e instanceof ApiRequestError && e.problem.detail ? e.problem.detail : 'Không xuất được Excel — thử lại.');
    } finally {
      setExporting(false);
    }
  };

  if (query.isPending) {
    return (
      <section style={{ marginBottom: 'var(--fg-space-5)' }}>
        <div style={{ marginBottom: 'var(--fg-space-2)' }}>
          <FgText style="h4">{lane.title}</FgText>
        </div>
        <div className="fg-card" style={{ padding: 'var(--fg-space-5)' }}>
          <FgSkeletonTable rows={4} cols={6} />
        </div>
      </section>
    );
  }
  // khối trống → ẩn (giữ hành vi cũ: chỉ hiện khối có hồ sơ)
  if (total === 0) return null;

  // TỔNG TIỀN của MỌI kết quả (không phải trang đang xem) — server cộng qua `sum_all_amount`
  const allSum = query.data?.summary?.compact ?? formatMoney(sum(rows.map((r) => money(r.amount as { minor: unknown; currency?: string })), 'VND'), { mode: 'compact' });
  return (
    <section style={{ marginBottom: 'var(--fg-space-5)' }}>
      {/* trái: tên khối + tổng tiền mọi kết quả · giữa: số hồ sơ · phải: nút xuất Excel */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: '1fr auto 1fr',
          alignItems: 'baseline',
          gap: 'var(--fg-space-3)',
          marginBottom: 'var(--fg-space-2)',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'baseline', gap: 'var(--fg-space-3)', minWidth: 0, flexWrap: 'wrap' }}>
          <FgText style="h4">{lane.title}</FgText>
          <FgText style="bodyS" color="muted">
            tổng <span className="fg-num">{allSum}</span>
          </FgText>
        </div>
        <FgText style="bodyS" color="muted">
          {total} hồ sơ
        </FgText>
        <div style={{ justifySelf: 'end' }}>
          <FgButton size="small" variant="secondary" disabled={exporting} onClick={() => void onExport()} aria-label={`Xuất Excel: ${lane.title}`}>
            {exporting ? 'Đang xuất…' : '⤓ Excel'}
          </FgButton>
        </div>
      </div>
      <div className="fg-card" style={{ padding: 0, overflow: 'hidden' }}>
        <FgTable<QueueRow>
          rowKey="_id"
          columns={cols}
          dataSource={rows}
          onChange={onSortChange((v) => setSort(v || defaultSort))}
          onRow={(r) => ({
            onClick: (e) => {
              // ô tick vùng chạm lớn là <label>: bấm ô ≠ mở hồ sơ
              if ((e.target as HTMLElement).closest('a,input,button,label')) return;
              navigate(deepLink(r));
            },
            style: { cursor: 'pointer' },
          })}
        />
        {total > Math.min(pageSize, DEFAULT_PAGE_SIZE) ? (
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 'var(--fg-space-2)', padding: 'var(--fg-space-4) 0' }}>
            <FgText style="caption" color="muted">
              {`Hiển thị ${(page - 1) * pageSize + 1}–${Math.min(page * pageSize, total)} / ${total} hồ sơ`}
            </FgText>
            <FgPagination
              size="small"
              current={page}
              pageSize={pageSize}
              total={total}
              showSizeChanger
              pageSizeOptions={PAGE_SIZES.map(String)}
              onChange={(p, s) => {
                setPage(p);
                setPageSize(PAGE_SIZES.includes(s) ? s : DEFAULT_PAGE_SIZE);
              }}
            />
          </div>
        ) : null}
      </div>
    </section>
  );
}

/**
 * Màn danh sách chia swimlane: mỗi khối một `SwimlaneBlock` ĐỘC LẬP (sort + paging riêng).
 * Khối trống tự ẩn; mọi khối đều trống → hiện empty state chung của cả màn.
 */
function SwimlaneBoard({
  lanes,
  filters,
  columns,
  defaultSort,
  emptyState,
}: {
  lanes: Swimlane[];
  filters: DocListFilters;
  columns: TableColumnsType<QueueRow>;
  defaultSort: string;
  emptyState: ReactNode;
}): ReactNode {
  const [laneStatus, setLaneStatus] = useState<Record<string, { loading: boolean; total: number }>>({});
  const onStatus = useCallback((key: string, st: { loading: boolean; total: number }) => {
    setLaneStatus((prev) => {
      const cur = prev[key];
      return cur && cur.loading === st.loading && cur.total === st.total ? prev : { ...prev, [key]: st };
    });
  }, []);
  const allReported = lanes.every((l) => laneStatus[l.key]);
  const allEmpty = allReported && lanes.every((l) => !laneStatus[l.key]!.loading && laneStatus[l.key]!.total === 0);
  return (
    <>
      {lanes.map((lane) => (
        <SwimlaneBlock key={lane.key} lane={lane} filters={filters} columns={columns} defaultSort={defaultSort} onStatus={onStatus} />
      ))}
      {allEmpty ? emptyState : null}
    </>
  );
}

export function DocListScreen({
  title,
  source,
  fixed = {},
  bulk,
  createHref,
  createLabel,
  showCreatedAt = false,
  defaultSort,
  swimlanes,
  approvalTabs = false,
}: DocListConfig): ReactNode {
  const { can, scope } = useAuth();
  const canCreate = can('doc:create');
  const navigate = useNavigate();
  const [params, setParams] = useUrlSearchParamsShim();
  const get = (k: string) => params.get(k) ?? '';
  const setFilter = (k: string, v: string) => {
    const next = new URLSearchParams(params);
    if (v) next.set(k, v);
    else next.delete(k);
    next.delete('page');
    setParams(next);
  };

  // APPR-01: tab trên URL (?tab=later) để deep-link / F5 / quay lại giữ đúng tab đang xem.
  const activeTab: ApprovalTab = approvalTabs && get('tab') === 'later' ? 'later' : 'turn';
  const setTab = (tab: ApprovalTab) => {
    const next = new URLSearchParams(params);
    if (tab === 'later') next.set('tab', 'later');
    else next.delete('tab');
    // đổi tab là đổi tập hồ sơ ⇒ về trang 1 (không giữ số trang của tab kia)
    next.delete('page');
    setParams(next);
  };

  // phân trang nằm trên URL (giữ trang khi tải lại / quay lại): ?page=2&size=50
  const page = Math.max(1, Math.trunc(Number(get('page'))) || 1);
  const sizeParam = Number(get('size'));
  const pageSize = PAGE_SIZES.includes(sizeParam) ? sizeParam : DEFAULT_PAGE_SIZE;
  /** Đổi trang / cỡ trang trong MỘT lần ghi URL — giữ nguyên bộ lọc. */
  const onPageChange = (p: number, s: number) => {
    const next = new URLSearchParams(params);
    if (p > 1) next.set('page', String(p));
    else next.delete('page');
    if (s !== DEFAULT_PAGE_SIZE) next.set('size', String(s));
    else next.delete('size');
    setParams(next);
  };

  const [qText, setQText] = useState(get('q'));
  const qDebounced = useDebounced(qText, 300);
  useEffect(() => {
    // URL đổi từ ngoài (nút Xóa lọc, deep-link) → ô tìm theo
    if (get('q') !== qText) setQText(get('q'));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [params.get('q')]);
  useEffect(() => {
    if (qDebounced !== get('q')) setFilter('q', qDebounced);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [qDebounced]);

  // [v2] lọc theo đối tác / tag — danh sách phiếu và hàng chờ "Chờ tôi duyệt" (processed không có tham số này)
  const filterable = source === 'documents' || source === 'queue';
  const partnerParam = filterable ? get('partner_id') : '';
  const tagParam = filterable ? get('tag_ids') : '';
  const tagIds = useMemo(() => parseTagParam(tagParam), [tagParam]);
  /**
   * Lọc NGÀY TẠO theo tháng — chỉ danh sách PHIẾU (Thu/Chi, cần bổ sung, chuyển nội bộ), nơi có
   * cột "Ngày tạo": hàng chờ APPR-01 giữ thanh lọc tối giản (ô tìm + đối tác + tag) và "Tôi đã
   * duyệt" không nhận tham số này.
   *
   * 6 tháng gần nhất (mới nhất trước) — ô chọn chỉ có TỪNG THÁNG trong phạm vi này, không chọn
   * ngày lẻ. URL là state của danh sách, nên nếu bookmark/deep-link mang tháng CŨ hơn (ngoài 6
   * tháng) thì vẫn giữ lọc đúng tháng đó và chèn nhãn vào ô chọn — không âm thầm bỏ lọc để bảng
   * lệch với tham số trên URL (cùng cách `PartnerFilter` giữ đối tác đang lọc ngoài kết quả tìm).
   */
  const monthParam = source === 'documents' ? parseMonthParam(get('created_month')) : '';
  const monthOptions = useMemo(() => {
    const opts = recentMonthOptions();
    return monthParam && !opts.some((o) => o.value === monthParam)
      ? [{ value: monthParam, label: createdMonthLabel(monthParam) }, ...opts]
      : opts;
  }, [monthParam]);
  // "Chờ đến lượt tôi duyệt" (ô "Phạm vi hồ sơ" của màn danh sách) = mine=to_approve + awaiting=later.
  const untilMyTurn = source === 'documents' && get('mine') === 'waiting_turn';

  /**
   * Thứ tự mặc định của cả màn: `processed` luôn theo ngày tạo mới nhất; còn lại dùng `defaultSort`
   * của màn (Thu/Chi = mới tạo trước) rồi mới tới `-waiting` của khung chung.
   */
  const screenDefaultSort = source === 'processed' ? PROCESSED_DEFAULT_SORT : (defaultSort ?? DEFAULT_SORT);

  const filters: DocListFilters = useMemo(
    () => ({
      ...fixed,
      q: qDebounced || undefined,
      // chế độ swimlane tự nhóm theo trạng thái → bỏ lọc trạng thái để mọi lane có dữ liệu
      status: swimlanes ? undefined : get('status') || (fixed.status as DocListFilters['status']) || undefined,
      mine: untilMyTurn ? 'to_approve' : (get('mine') as DocListFilters['mine']) || fixed.mine,
      awaiting: untilMyTurn ? 'later' : undefined,
      sort: get('sort') || fixed.sort || screenDefaultSort,
      overdue_only: fixed.overdue_only,
      partner_id: partnerParam || undefined,
      tag_ids: tagIds.length ? tagIds : undefined,
      created_month: monthParam || undefined,
      limit: pageSize,
      page,
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [qDebounced, get('status'), get('mine'), get('sort'), get('created_month'), fixed, swimlanes, partnerParam, tagIds, monthParam, pageSize, page, untilMyTurn, screenDefaultSort],
  );

  // Hàng chờ nhận đủ bộ lọc của server (q, đối tác, tag, tab) — APPR-01 bỏ ô lọc trạng thái (2 tab chia sẵn).
  const queueFilters: QueueFilters = useMemo(
    () => ({
      limit: pageSize,
      page,
      q: qDebounced || undefined,
      partner_id: partnerParam || undefined,
      tag_ids: tagIds.length ? tagIds : undefined,
      sort: get('sort') || screenDefaultSort,
      ...(approvalTabs ? { awaiting: activeTab } : { status: get('status') || undefined }),
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [qDebounced, get('status'), partnerParam, tagIds, pageSize, page, get('sort'), approvalTabs, activeTab, screenDefaultSort],
  );
  const queue = useQueue(queueFilters, source === 'queue');
  // Badge tab "Chờ tôi duyệt" = số phiếu đến lượt tôi duyệt (cùng endpoint /queue, cùng bộ lọc phạm vi).
  const turnCount = useAwaitingTurnCount(approvalTabs);
  // Chế độ swimlane: MỖI KHỐI tự fetch (sort + paging riêng) → khỏi cần query chung.
  const docs = useDocuments(filters, source === 'documents' && !swimlanes);
  const processed = useProcessed(pageSize, source === 'processed', qDebounced || undefined, page, get('sort') || PROCESSED_DEFAULT_SORT);
  const query = source === 'queue' ? queue : source === 'processed' ? processed : docs;

  const [selected, setSelected] = useState<Record<string, QueueRow>>({});
  const [bulkOpen, setBulkOpen] = useState(false);
  const anyFilter = Boolean(qDebounced || get('status') || get('mine') || partnerParam || tagIds.length || monthParam);
  const baseColumns = useDocColumns(showCreatedAt);
  // Tiêu đề cột chỉ hiển thị mũi tên; thứ tự do máy chủ trả theo `?sort=` (bảng phân trang — sắp trên trang là sai)
  const columns = useMemo(
    () => withServerSort(baseColumns, SORTABLE_COLUMNS, get('sort'), screenDefaultSort),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [baseColumns, params, screenDefaultSort],
  );
  const isCardView = useIsCardView();
  // Duyệt hàng loạt chỉ dành cho người có quyền duyệt; kế toán thực thi không chọn bulk.
  const selectable = Boolean(bulk) && can('approval:act');

  const selectedList = Object.values(selected);
  const selectedTotal = useMemo(
    () => sum(selectedList.map((r) => money(r.amount as { minor: unknown; currency?: string })), 'VND'),
    [selectedList],
  );

  /** Xoá mọi bộ lọc trong MỘT lần ghi URL (gọi setFilter lặp sẽ mất các thay đổi trước đó). */
  const clearAll = () => {
    setQText('');
    const next = new URLSearchParams(params);
    for (const k of ['q', 'status', 'mine', 'partner_id', 'tag_ids', 'created_month', 'page']) next.delete(k);
    setParams(next);
  };

  return (
    <>
      <FgPageHeader
        title={title}
        actions={
          createHref && canCreate ? (
            <Link to={createHref}>
              <FgButton variant="primary">{createLabel}</FgButton>
            </Link>
          ) : undefined
        }
      />

      {approvalTabs ? (
        <FgTabs
          activeKey={activeTab}
          onChange={(k: string) => setTab(k === 'later' ? 'later' : 'turn')}
          items={[
            {
              key: 'turn',
              label: (
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                  Chờ tôi duyệt
                  <Badge
                    count={turnCount.data?.summary?.count ?? 0}
                    overflowCount={9999}
                    showZero
                    size="small"
                    color="var(--fg-action-primary)"
                  />
                </span>
              ),
            },
            { key: 'later', label: 'Chờ đến lượt tôi duyệt' },
          ]}
          style={{ marginBottom: 'var(--fg-space-2)' }}
        />
      ) : null}

      <FilterBar>
        {swimlanes || approvalTabs ? null : (
          <FgSelect ariaLabel="Lọc theo trạng thái" options={STATUS_OPTIONS} value={get('status')} onChange={(v) => setFilter('status', v ?? '')} style={{ width: 200 }} />
        )}
        {source === 'documents' ? (
          <FgSelect ariaLabel="Phạm vi hồ sơ" options={MINE_OPTIONS} value={get('mine')} onChange={(v) => setFilter('mine', v ?? '')} style={{ width: 190 }} />
        ) : null}
        {/* Ngày tạo: CHỈ chọn theo từng tháng, đúng 6 tháng gần nhất (không chọn ngày lẻ) */}
        {source === 'documents' ? (
          <FgSelect
            ariaLabel="Lọc theo ngày tạo"
            options={monthOptions}
            value={monthParam}
            onChange={(v) => setFilter('created_month', v ?? '')}
            placeholder="Mọi tháng"
            allowClear
            style={{ width: 170 }}
          />
        ) : null}
        {filterable && !approvalTabs && can('partner:read') ? (
          <PartnerFilter value={partnerParam} onChange={(id) => setFilter('partner_id', id)} />
        ) : null}
        {filterable && !approvalTabs ? (
          <TagFilter
            value={tagIds}
            onChange={(ids) => setFilter('tag_ids', ids.join(','))}
            companyId={scope === SCOPE_ALL ? null : scope}
            size="middle"
          />
        ) : null}
        {/* swimlane: mỗi bảng tự sort trên tiêu đề cột của nó — ô chọn sort chung vô nghĩa */}
        {isCardView && !swimlanes ? (
          <FgSelect ariaLabel="Sắp xếp" options={SORTS} value={get('sort') || screenDefaultSort} onChange={(v) => setFilter('sort', v ?? '')} style={{ width: 180 }} />
        ) : null}
        <FgSearchInput value={qText} onChange={setQText} />
        {anyFilter ? (
          <FgButton className="fg-filterbar-span" size="small" variant="ghost" onClick={clearAll}>
            Xóa lọc
          </FgButton>
        ) : null}
      </FilterBar>

      {/* Swimlane (mặc định của Phiếu thu/Phiếu chi): từng khối là bảng độc lập — sort cột riêng, phân trang riêng */}
      {swimlanes ? (
        <SwimlaneBoard
          lanes={swimlanes}
          filters={filters}
          columns={baseColumns}
          defaultSort={screenDefaultSort}
          emptyState={
            anyFilter ? (
              <div className="fg-card">
                <FgEmptyState
                  glyph="⌕"
                  title="Không có kết quả với bộ lọc hiện tại"
                  description="Thử bỏ bớt bộ lọc hoặc tìm bằng mã hồ sơ (PC-2026-…)."
                  action={<FgButton onClick={clearAll}>Xóa toàn bộ bộ lọc</FgButton>}
                />
              </div>
            ) : (
              <div className="fg-card">
                <FgEmptyState
                  glyph="✓"
                  tone="success"
                  title="Chưa có hồ sơ nào"
                  action={createHref && canCreate ? <Link to={createHref}><FgButton variant="primary">{createLabel}</FgButton></Link> : undefined}
                />
              </div>
            )
          }
        />
      ) : (
      <FgQuery
        query={query}
        skeleton={
          <div className="fg-card" style={{ padding: 'var(--fg-space-5)' }}>
            <FgSkeletonTable rows={8} cols={6} />
          </div>
        }
      >
        {(data) => {
          const rows = data.items ?? [];
          // FgPagination (docs/03_screens.md): hiện khi có hơn cỡ trang nhỏ nhất; trang vượt quá (URL cũ) → về trang 1
          const pager =
            data.total > PAGE_SIZES[0]! ? (
              <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 'var(--fg-space-2)', padding: 'var(--fg-space-4) 0' }}>
                <FgText style="caption" color="muted">
                  {`Hiển thị ${(page - 1) * pageSize + 1}–${Math.min(page * pageSize, data.total)} / ${data.total} hồ sơ`}
                </FgText>
                <FgPagination
                  current={page}
                  pageSize={pageSize}
                  total={data.total}
                  showSizeChanger
                  pageSizeOptions={PAGE_SIZES.map(String)}
                  onChange={onPageChange}
                />
              </div>
            ) : null;
          if (!rows.length && page > 1 && data.total > 0)
            return (
              <div className="fg-card">
                <FgEmptyState
                  glyph="⌕"
                  title="Trang này không còn hồ sơ"
                  description="Danh sách đã thay đổi so với lần xem trước."
                  action={<FgButton onClick={() => onPageChange(1, pageSize)}>Về trang 1</FgButton>}
                />
              </div>
            );
          if (!rows.length)
            return anyFilter ? (
              <div className="fg-card">
                <FgEmptyState
                  glyph="⌕"
                  title="Không có kết quả với bộ lọc hiện tại"
                  description="Thử bỏ bớt bộ lọc hoặc tìm bằng mã hồ sơ (PC-2026-…)."
                  action={<FgButton onClick={clearAll}>Xóa toàn bộ bộ lọc</FgButton>}
                />
              </div>
            ) : (
              <div className="fg-card">
                <FgEmptyState
                  glyph="✓"
                  tone="success"
                  title={
                    source !== 'queue'
                      ? 'Chưa có hồ sơ nào'
                      : activeTab === 'later'
                        ? 'Không có phiếu nào đang chờ cấp dưới duyệt'
                        : 'Không có hồ sơ nào chờ bạn'
                  }
                  description={
                    source !== 'queue'
                      ? undefined
                      : activeTab === 'later'
                        ? 'Mọi phiếu có bước duyệt của bạn đều đã đến lượt bạn xử lý.'
                        : 'Hàng chờ trống — mọi khoản đã được xử lý.'
                  }
                  action={createHref && canCreate ? <Link to={createHref}><FgButton variant="primary">{createLabel}</FgButton></Link> : undefined}
                />
              </div>
            );
          const allSelected = rows.length > 0 && rows.every((r) => !!selected[r._id]);
          const someSelected = !allSelected && rows.some((r) => !!selected[r._id]);
          /** chọn/bỏ chọn CẢ TRANG đang hiện — không đụng lựa chọn của trang khác. */
          const togglePage = (on: boolean) =>
            setSelected((s) => {
              if (!on) {
                const n = { ...s };
                for (const r of rows) delete n[r._id];
                return n;
              }
              const n = { ...s };
              for (const r of rows) n[r._id] = r;
              return n;
            });
          const tableColumns = selectable
            ? ([
                {
                  key: 'sel',
                  width: 56,
                  // ô tick ở tiêu đề cho màn hình cảm ứng: chọn cả trang bằng một chạm
                  title: (
                    <FgCheckbox
                      ariaLabel={allSelected ? 'Bỏ chọn cả trang' : 'Chọn cả trang'}
                      checked={allSelected}
                      indeterminate={someSelected}
                      onChange={togglePage}
                    />
                  ),
                  render: (_v: unknown, r: QueueRow) => (
                    <FgCheckbox
                      ariaLabel={`Chọn ${r.code}`}
                      checked={!!selected[r._id]}
                      onChange={(on) =>
                        setSelected((s) => {
                          const n = { ...s };
                          if (on) n[r._id] = r;
                          else delete n[r._id];
                          return n;
                        })
                      }
                    />
                  ),
                },
                ...columns,
              ] as TableColumnsType<QueueRow>)
            : columns;

          const renderTable = (list: QueueRow[], footer?: ReactNode) => (
            <div className="fg-card" style={{ padding: 0, overflow: 'hidden' }}>
              <FgTable<QueueRow>
                rowKey="_id"
                columns={tableColumns}
                dataSource={list}
                onChange={onSortChange((v) => setFilter('sort', v))}
                onRow={(r) => ({
                  onClick: (e) => {
                    // ô tick vùng chạm lớn là <label>: bấm ô ≠ mở hồ sơ
                    if ((e.target as HTMLElement).closest('a,input,button,label')) return;
                    navigate(deepLink(r));
                  },
                  style: { cursor: 'pointer' },
                })}
              />
              {footer}
            </div>
          );

          // Swimlane: MỖI KHỐI một bảng độc lập (sort + phân trang riêng) — xem SwimlaneBoard.
          return (
            <>
              {renderTable(
                rows,
                <>
                  {data.summary ? (
                    <div style={{ padding: 'var(--fg-space-3) var(--fg-space-5)', borderTop: '1px solid var(--fg-border-subtle)' }}>
                      <FgText style="bodyS" color="muted">
                        {data.summary.count} hồ sơ · tổng <span className="fg-num">{data.summary.compact}</span>
                        {source === 'queue' ? ' đang chờ' : ''}
                      </FgText>
                    </div>
                  ) : null}
                  {pager}
                </>,
              )}

              {selectable && selectedList.length ? (
                <div className="fg-bulkbar" role="region" aria-label="Thao tác hàng loạt">
                  <span>Đã chọn {selectedList.length}</span>
                  <strong>Tổng {formatMoney(selectedTotal, { mode: 'compact' })}</strong>
                  <button type="button" className="fg-bulkbar-btn fg-bulkbar-btn--primary" onClick={() => setBulkOpen(true)}>
                    Duyệt hàng loạt →
                  </button>
                  <button type="button" className="fg-bulkbar-btn" onClick={() => setSelected({})}>
                    Bỏ chọn
                  </button>
                </div>
              ) : null}

              {bulkOpen ? (
                <BulkApproveModal
                  rows={selectedList}
                  onClose={() => setBulkOpen(false)}
                  onDone={() => {
                    setSelected({});
                    setBulkOpen(false);
                    void query.refetch();
                  }}
                />
              ) : null}
            </>
          );
        }}
      </FgQuery>
      )}
    </>
  );
}

function FgSearchInput({ value, onChange }: { value: string; onChange: (v: string) => void }): ReactNode {
  return (
    <input
      className="fg-filterbar-span"
      value={value}
      onChange={(e) => onChange(e.target.value)}
      placeholder="Tìm mã, nội dung, đối tác, STK, MST, tag…"
      aria-label="Tìm kiếm trong danh sách"
      // cùng chiều cao với ô chọn (FgSelect mặc định của antd = control-md 40px) để cả hàng lọc thẳng một dòng
      style={{
        flex: '1 1 220px',
        minWidth: 200,
        maxWidth: 360,
        height: 'var(--fg-control-md, 40px)',
        padding: '0 12px',
        borderRadius: 'var(--fg-radius-md)',
        border: '1px solid var(--fg-border-default)',
        background: 'var(--fg-bg-surface)',
        color: 'var(--fg-text-primary)',
      }}
    />
  );
}

/** URLSearchParams qua react-router (không import trực tiếp để giữ 1 nơi). */
function useUrlSearchParamsShim(): [URLSearchParams, (p: URLSearchParams) => void] {
  const [params, setParams] = useSearchParams();
  return [params, (p: URLSearchParams) => setParams(p, { replace: true })];
}

/* --------- các route cụ thể chỉ là config của khung --------- */

/**
 * APPR-01 — 2 tab chia theo thứ tự cấp duyệt, sort mặc định chờ lâu nhất, bulk bật.
 * "Chờ tôi duyệt" (badge = số phiếu đến lượt tôi) · "Chờ đến lượt tôi duyệt" (?tab=later, không badge).
 */
export function ApprovalQueueScreen(): ReactNode {
  return <DocListScreen title="Chờ tôi duyệt" source="queue" bulk approvalTabs />;
}

/** APPR-02 — đã duyệt. */
export function ProcessedScreen(): ReactNode {
  return <DocListScreen title="Tôi đã duyệt" source="processed" />;
}

/** APPR-03 — bị trả về / cần bổ sung. */
export function ChangesRequestedScreen(): ReactNode {
  return <DocListScreen title="Hồ sơ cần bổ sung" source="documents" fixed={{ status: 'changes_requested' }} />;
}

/** CHI-01 — danh sách chi (swimlane: đã duyệt chờ chi lên đầu cho kế toán), phiếu mới tạo nhất lên trước. */
export function SpendListScreen(): ReactNode {
  return (
    <DocListScreen
      title="Phiếu chi"
      source="documents"
      fixed={{ kind: 'spend' }}
      createHref="/chi/moi"
      createLabel="+ Đề nghị chi"
      showCreatedAt
      defaultSort={NEWEST_FIRST_SORT}
      swimlanes={SPEND_LANES}
    />
  );
}

/** CHI-04 — ghim pending.* (cùng khung, filter ghim qua URL mặc định). */
export function SpendPendingScreen(): ReactNode {
  return (
    <DocListScreen
      title="Chi chờ duyệt"
      source="documents"
      fixed={{ kind: 'spend', status: PENDING_APPROVAL_STATUSES }}
      showCreatedAt
      defaultSort={NEWEST_FIRST_SORT}
    />
  );
}

/** CHI-07 — đã thanh toán. */
export function SpendPaidScreen(): ReactNode {
  return (
    <DocListScreen
      title="Chi đã thanh toán"
      source="documents"
      fixed={{ kind: 'spend', status: 'paid' }}
      showCreatedAt
      defaultSort={NEWEST_FIRST_SORT}
    />
  );
}

/** THU-01 — danh sách thu (swimlane: đã duyệt chờ thu lên đầu cho kế toán thực hiện), phiếu mới tạo nhất lên trước. */
export function IncomeListScreen(): ReactNode {
  return (
    <DocListScreen
      title="Phiếu thu"
      source="documents"
      fixed={{ kind: 'income' }}
      createHref="/thu/moi"
      createLabel="+ Khoản thu"
      showCreatedAt
      defaultSort={NEWEST_FIRST_SORT}
      swimlanes={INCOME_LANES}
    />
  );
}

/** THU-04 — thu quá hạn. */
export function IncomeOverdueScreen(): ReactNode {
  return (
    <DocListScreen
      title="Thu quá hạn"
      source="documents"
      fixed={{ kind: 'income', overdue_only: 'true' }}
      showCreatedAt
      defaultSort={NEWEST_FIRST_SORT}
    />
  );
}

/** DANH MỤC — chuyển tiền nội bộ + đảo hạn mở (link DOC-01). */
export function InternalListScreen(): ReactNode {
  return <DocListScreen title="Chuyển tiền nội bộ" source="documents" fixed={{ kind: 'internal' }} createHref="/ngan-hang/chuyen-noi-bo/moi" createLabel="+ Chuyển nội bộ" />;
}

/** tiện ích dùng chung: quá 7 ngày chờ → nổi bật ở bảng aging. */
export const isStaleRow = (waitingDays: number): boolean => waitingDays > 7;
export const daysFrom = (iso: string): number => daysBetween(iso, today());
