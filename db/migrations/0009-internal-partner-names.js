/**
 * 0009 — chuẩn hoá tên đối tác "Công ty trong tập đoàn" theo quy ước mới (v2 §5.1, §11.6).
 *
 * Lỗi cũ: tên ghép `Tên công ty · Tên tài khoản`, mà ô "Tên tài khoản" ở màn ngân hàng là
 * **Chủ tài khoản** — theo quy định ngân hàng VN người dùng nhập đúng tên đầy đủ của công ty
 * ⇒ tên đối tác lặp hai lần ("Công ty Xây dựng Minh Phúc · Công ty Xây dựng Minh Phúc").
 * Quy ước mới (`internalPartnerName` ở @fingate/shared, cùng bản ở 0007): khi chủ TK trùng tên
 * công ty, phần phân biệt rơi xuống tên ngân hàng / quỹ ⇒ "Công ty Xây dựng Minh Phúc · Vietcombank";
 * chủ TK có tên riêng ("TK lương") thì vẫn giữ `Công ty · TK lương`.
 *
 * Việc làm: với MỌI đối tác loại `internal`, tính lại tên từ công ty + tài khoản gốc
 * (`internal_account_id`) và ghi khi khác (so khớp bỏ hoa thường / khoảng trắng thừa).
 * Chỉ đổi `name` + `name_key` — không đụng NH/STK/trạng thái (đồng bộ theo gốc vẫn do
 * `syncInternalPartners` khi công ty / tài khoản được sửa).
 *
 * Bỏ qua và báo cáo:
 *  - đối tác `internal` CHƯA gắn TK gốc (`internal_account_id` null): tên do người dùng gõ, không suy được nguồn;
 *  - tài khoản gốc hoặc công ty gốc đã xoá / không đọc được.
 * Hai tài khoản cùng một ngân hàng của cùng một công ty sẽ cho tên giống nhau — chấp nhận có chủ đích:
 * định danh thật của đối tác là `code` + STK, và đây là quy ước tên người dùng chọn.
 *
 * Nguyên tắc:
 *  - Idempotent: chạy lại không đổi gì (tên đã khớp nguồn ⇒ không ghi, không thêm lịch sử).
 *  - CAS trên `name` cũ: sửa đồng thời (form đối tác / `syncInternalPartners`) ⇒ bỏ qua và báo.
 *  - Ghi `history` dạng `{ name: { from, to } }` như mọi lần đổi tên (v2 §5.1) để truy vết.
 *  - Không transaction (ADR-03) — runner chỉ ghi "đã áp dụng" khi `up()` không ném lỗi.
 *
 * Chạy: `pnpm db:migrate` (runner theo thứ tự tên file, sau 0008).
 * Xem trước: `pnpm build && node db/migrations/0009-internal-partner-names.js --dry-run`.
 */

export const MIGRATION_ID = '0009';

import { pathToFileURL } from 'node:url';

/* ------------------------------------------------------------------ *
 * Tiện ích thuần (không chạm DB) — cùng quy tắc với @fingate/shared
 * ------------------------------------------------------------------ */

/** Gộp khoảng trắng, NFC, trim (giống `normalizeNameKey` ở shared, các migration 0004/0007). */
export function cleanName(v) {
  return String(v ?? '').normalize('NFC').replace(/\s+/g, ' ').trim();
}

/** Khoá so khớp tên — chuẩn hoá + thường hoá (giống `normalizeNameKey`). */
export function nameKeyOf(v) {
  return cleanName(v).toLowerCase();
}

/**
 * Tên đối tác "công ty trong tập đoàn": `Công ty · <phần phân biệt TK>`.
 * Chủ TK trùng tên công ty ⇒ thay bằng tên ngân hàng / quỹ; không có gì phân biệt ⇒ chỉ tên công ty.
 */
export function internalPartnerName(companyName, accountName, bankName) {
  const co = cleanName(companyName);
  const holder = cleanName(accountName);
  const bank = cleanName(bankName);
  const tail = holder && nameKeyOf(holder) !== nameKeyOf(co) ? holder : bank;
  return tail && nameKeyOf(tail) !== nameKeyOf(co) ? `${co} · ${tail}` : co;
}

const idOf = (v) => (v === null || v === undefined ? null : String(v));

/**
 * Kế hoạch đổi tên (thuần, dễ kiểm thử).
 * @param partners  các đối tác loại `internal`: { _id, code, name, internal_account_id }
 * @param accounts  Map id tài khoản → { company_id, account_name, bank_name }
 * @param companies Map id công ty → tên
 * @returns { updates: [{ id, code, from, to }], skipped: [{ id, code, reason }], unchanged: number }
 */
export function planRenames(partners, accounts, companies) {
  const updates = [];
  const skipped = [];
  let unchanged = 0;

  for (const p of partners) {
    if (p.type !== 'internal') continue; // chặn im lặng nếu caller đưa lộn đối tác loại khác
    const accountId = idOf(p.internal_account_id);
    if (!accountId) {
      skipped.push({ id: idOf(p._id), code: p.code, reason: 'chưa gắn tài khoản gốc — tên gõ tay, không suy được nguồn' });
      continue;
    }
    const acct = accounts.get(accountId);
    if (!acct) {
      skipped.push({ id: idOf(p._id), code: p.code, reason: 'tài khoản gốc không còn tồn tại' });
      continue;
    }
    const companyName = companies.get(idOf(acct.company_id));
    if (!companyName) {
      skipped.push({ id: idOf(p._id), code: p.code, reason: 'công ty gốc của tài khoản không còn tồn tại' });
      continue;
    }

    const to = internalPartnerName(companyName, acct.account_name, acct.bank_name);
    if (!to || nameKeyOf(to) === nameKeyOf(p.name)) {
      unchanged += 1;
      continue;
    }
    updates.push({ id: idOf(p._id), code: p.code, from: p.name, to });
  }

  return { updates, skipped, unchanged };
}

/* ------------------------------------------------------------------ *
 * Ghi dữ liệu
 * ------------------------------------------------------------------ */

/** Lịch sử đối tác: `{ at, actor, changes }` — giống `syncInternalPartners` (PartnerSchema). */
function historyEntry(now, from, to) {
  return {
    at: now,
    actor: { user_id: null, name: `Migration ${MIGRATION_ID}` },
    changes: { name: { from, to } },
  };
}

/**
 * Chạy sửa. `dryRun: true` ⇒ chỉ tính + báo cáo, không ghi.
 * Trả về { checked, renamed, unchanged, skipped }.
 */
export async function up(conn, { dryRun = false } = {}) {
  const now = new Date();
  // `_id` là ObjectId — lọc/chuyển id chuỗi qua ObjectId của kết nối (giống migration 0007).
  const OID = conn.base?.Types?.ObjectId;
  const asId = (v) => (typeof OID === 'function' ? new OID(v) : v);
  const partners = await conn
    .collection('partners')
    .find({ type: 'internal' })
    .toArray();
  const accounts = new Map((await conn.collection('bank_accounts').find({}).toArray()).map((a) => [idOf(a._id), a]));
  const companies = new Map((await conn.collection('companies').find({}).toArray()).map((c) => [idOf(c._id), cleanName(c.name)]));

  const { updates, skipped, unchanged } = planRenames(partners, accounts, companies);

  let renamed = 0;
  if (!dryRun) {
    for (const u of updates) {
      // CAS trên `name` cũ: nếu đối tác vừa được sửa/đồng bộ bởi tiến trình khác thì bỏ qua, không ghi đè.
      const res = await conn
        .collection('partners')
        .updateOne(
          { _id: asId(u.id), name: u.from },
          { $set: { name: u.to, name_key: nameKeyOf(u.to), updated_at: now }, $push: { history: historyEntry(now, u.from, u.to) } },
        );
      if (res.matchedCount === 1) renamed += 1;
      else console.log(`  · partners ${u.code}: đã sửa đồng thời — bỏ qua`);
    }
  }

  for (const u of updates) console.log(`  · ${u.code}: "${u.from}" → "${u.to}"${dryRun ? ' (dry-run)' : ''}`);
  for (const s of skipped) console.log(`  · partners ${s.code}: bỏ qua — ${s.reason}`);
  console.log(
    `· ${MIGRATION_ID}${dryRun ? ' (dry-run, không ghi)' : ''}: đổi tên ${renamed}/${updates.length} đối tác nội bộ, ` +
      `đã đúng ${unchanged}, bỏ qua ${skipped.length}`,
  );
  return { checked: partners.length, renamed, unchanged, skipped: skipped.length };
}

/* ------------------------------------------------------------------ *
 * CLI: node db/migrations/0009-internal-partner-names.js --dry-run
 * ------------------------------------------------------------------ */

async function cli() {
  if (!process.argv.includes('--dry-run')) {
    console.error('Migration 0009 chạy trực tiếp chỉ có chế độ xem trước:  node db/migrations/0009-internal-partner-names.js --dry-run');
    console.error('Áp dụng thật chạy qua runner (ghi bảng trạng thái):        pnpm db:migrate');
    process.exitCode = 2;
    return;
  }
  const { withDb } = await import('../_common.js');
  const { connectDb } = await import('../../apps/api/dist/lib/mongo.js');
  await withDb(async () => {
    const mongoose = await connectDb();
    return up(mongoose.connection, { dryRun: true });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await cli();
}
