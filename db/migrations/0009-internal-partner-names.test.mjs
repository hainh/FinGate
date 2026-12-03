/**
 * Kiểm thử migration 0009 (chuẩn hoá tên đối tác "công ty trong tập đoàn") bằng bộ nhớ giả lập — không cần MongoDB.
 * Chạy: node --test db/migrations/0009-internal-partner-names.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { up, planRenames, internalPartnerName, cleanName, nameKeyOf } from './0009-internal-partner-names.js';

/* ----------------------------- bộ nhớ giả lập ----------------------------- */

function clone(v) {
  if (v === null || v === undefined) return v;
  if (v instanceof Date) return new Date(v.getTime());
  if (v instanceof FakeOid) return new FakeOid(v.v);
  if (Array.isArray(v)) return v.map(clone);
  if (typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clone(x)]));
  return v;
}

/** ObjectId giả: chỉ cần String() ổn định để so khớp `_id`. */
class FakeOid {
  constructor(v) {
    this.v = String(v);
  }
  toString() {
    return this.v;
  }
}

const eq = (a, b) => (a ?? null) === (b ?? null) || String(a ?? null) === String(b ?? null);

function matches(doc, filter) {
  return Object.entries(filter).every(([k, want]) => eq(doc[k], want));
}

function fakeConn(seed) {
  const data = new Map(Object.entries(seed).map(([k, rows]) => [k, rows.map(clone)]));
  return {
    data,
    base: { Types: { ObjectId: FakeOid } },
    collection(name) {
      const rowsOf = () => {
        if (!data.has(name)) data.set(name, []);
        return data.get(name);
      };
      return {
        find(filter = {}) {
          const out = rowsOf().filter((d) => matches(d, filter)).map(clone);
          return { toArray: async () => out };
        },
        async updateOne(filter, update) {
          const d = rowsOf().find((x) => matches(x, filter));
          if (!d) return { matchedCount: 0, modifiedCount: 0 };
          for (const [k, val] of Object.entries(update.$set ?? {})) d[k] = clone(val);
          for (const [k, val] of Object.entries(update.$push ?? {})) d[k] = [...(d[k] ?? []), clone(val)];
          return { matchedCount: 1, modifiedCount: 1 };
        },
      };
    },
  };
}

/* ------------------------------- dữ liệu mẫu ------------------------------ */

const CO_MP = 'co-mp';
const CO_AP = 'co-ap';
const ACCT_VCB = 'acct-vcb';
const ACCT_CASH = 'acct-cash';
const ACCT_MISSING = 'acct-deleted';

const seed = () => ({
  companies: [{ _id: CO_MP, name: 'Công ty TNHH Xây dựng Minh Phúc' }, { _id: CO_AP, name: 'Công ty CP Thương mại An Phú' }],
  bank_accounts: [
    // chủ TK trùng tên công ty — đúng quy định ngân hàng VN, nguồn gốc của lỗi lặp tên
    { _id: ACCT_VCB, company_id: CO_MP, account_name: 'Công ty TNHH Xây dựng Minh Phúc', bank_name: 'Vietcombank' },
    { _id: ACCT_CASH, company_id: CO_AP, account_name: 'Công ty CP Thương mại An Phú', bank_name: 'Quỹ tiền mặt An Phú' },
  ],
  partners: [
    { _id: 'p-dup', code: 'DT-001', type: 'internal', name: 'Công ty TNHH Xây dựng Minh Phúc · Công ty TNHH Xây dựng Minh Phúc', internal_account_id: ACCT_VCB, history: [] },
    { _id: 'p-ok', code: 'DT-002', type: 'internal', name: 'Công ty CP Thương mại An Phú · Quỹ tiền mặt An Phú', internal_account_id: ACCT_CASH, history: [] },
    { _id: 'p-named', code: 'DT-003', type: 'internal', name: 'Minh Phúc · TK giải ngân', internal_account_id: ACCT_VCB, history: [] },
    { _id: 'p-unlinked', code: 'DT-004', type: 'internal', name: 'Nội bộ · Nội bộ', internal_account_id: null, history: [] },
    { _id: 'p-orphan', code: 'DT-005', type: 'internal', name: 'Xóa mất · Xóa mất', internal_account_id: ACCT_MISSING, history: [] },
    { _id: 'p-cust', code: 'DT-006', type: 'customer', name: 'Không đụng tới · Không đụng tới', internal_account_id: ACCT_VCB, history: [] },
  ],
});

/* -------------------------- quy tắc tên (thuần) --------------------------- */

test('internalPartnerName — chủ TK trùng tên công ty thì dùng tên ngân hàng, không lặp', () => {
  assert.equal(internalPartnerName('Công ty A', 'Công ty A', 'Vietcombank'), 'Công ty A · Vietcombank');
  assert.equal(internalPartnerName('Công ty A', 'công   TY  a', 'Quỹ tiền mặt'), 'Công ty A · Quỹ tiền mặt');
});

test('internalPartnerName — chủ TK có tên riêng thì giữ "Công ty · Tên TK"', () => {
  assert.equal(internalPartnerName('Công ty A', 'TK giải ngân', 'VCB'), 'Công ty A · TK giải ngân');
});

test('internalPartnerName — không còn gì phân biệt thì chỉ tên công ty', () => {
  assert.equal(internalPartnerName('Công ty A', 'Công ty A', ''), 'Công ty A');
  assert.equal(internalPartnerName('Công ty A', '', 'Công ty A'), 'Công ty A');
  assert.equal(internalPartnerName('Công ty A', '', ''), 'Công ty A');
});

/* --------------------------- kế hoạch đổi tên ----------------------------- */

test('planRenames — chỉ tính trên đối tác internal có nguồn, bỏ qua loại khác và bản thiếu nguồn', () => {
  const c = seed();
  const accounts = new Map(c.bank_accounts.map((a) => [a._id, a]));
  const companies = new Map(c.companies.map((x) => [x._id, cleanName(x.name)]));
  const { updates, skipped, unchanged } = planRenames(c.partners, accounts, companies);

  assert.deepEqual(
    updates.map((u) => [u.code, u.to]),
    [
      ['DT-001', 'Công ty TNHH Xây dựng Minh Phúc · Vietcombank'],
      ['DT-003', 'Công ty TNHH Xây dựng Minh Phúc · Vietcombank'],
    ],
  );
  assert.equal(unchanged, 1, 'DT-002 đã đúng quy ước ⇒ không đổi');
  assert.deepEqual(
    skipped.map((s) => s.code),
    ['DT-004', 'DT-005'],
    'chưa gắn TK gốc / TK gốc đã xoá ⇒ bỏ qua và báo cáo',
  );
});

/* --------------------------------- up() ---------------------------------- */

test('up đổi tên lặp thành "Công ty · Ngân hàng", ghi name_key chuẩn hoá và lịch sử', async () => {
  const conn = fakeConn(seed());
  const res = await up(conn);

  const rows = conn.data.get('partners');
  const dup = rows.find((r) => r._id === 'p-dup');
  assert.equal(dup.name, 'Công ty TNHH Xây dựng Minh Phúc · Vietcombank');
  assert.equal(dup.name_key, nameKeyOf(dup.name), 'name_key khớp chuẩn hoá của shared');
  assert.equal(dup.history.length, 1);
  assert.deepEqual(dup.history[0].changes.name, {
    from: 'Công ty TNHH Xây dựng Minh Phúc · Công ty TNHH Xây dựng Minh Phúc',
    to: 'Công ty TNHH Xây dựng Minh Phúc · Vietcombank',
  });
  assert.match(dup.history[0].actor.name, /Migration 0009/);
  assert.equal(res.renamed, 2);
});

test('up không đụng đối tác loại khác, bản chưa gắn TK và bản đã đúng', async () => {
  const conn = fakeConn(seed());
  await up(conn);
  const rows = conn.data.get('partners');
  assert.equal(rows.find((r) => r._id === 'p-cust').name, 'Không đụng tới · Không đụng tới');
  assert.equal(rows.find((r) => r._id === 'p-unlinked').name, 'Nội bộ · Nội bộ');
  assert.equal(rows.find((r) => r._id === 'p-ok').history.length, 0);
});

test('chạy lại là idempotent: lần hai không đổi tên, không thêm lịch sử', async () => {
  const conn = fakeConn(seed());
  await up(conn);
  const after1 = clone(conn.data.get('partners'));
  const res2 = await up(conn);
  assert.equal(res2.renamed, 0);
  assert.deepEqual(conn.data.get('partners'), after1);
});

test('dry-run báo cáo nhưng không ghi DB', async () => {
  const conn = fakeConn(seed());
  const res = await up(conn, { dryRun: true });
  assert.equal(res.renamed, 0);
  const rows = conn.data.get('partners');
  assert.match(rows.find((r) => r._id === 'p-dup').name, /· Công ty TNHH/);
  assert.equal(rows.find((r) => r._id === 'p-dup').history.length, 0);
});

test('bản ghi đã bị sửa đồng thời (name khác lúc lập kế hoạch) ⇒ CAS bỏ qua, không ghi đè', async () => {
  const conn = fakeConn(seed());
  // migration đọc danh sách rồi mới ghi: đổi tên trong DB sau bước đọc ⇒ bộ lọc CAS không còn khớp
  const originalCollection = conn.collection.bind(conn);
  let tampered = false;
  conn.collection = (name) => {
    const c = originalCollection(name);
    if (name !== 'partners') return c;
    const originalFind = c.find;
    c.find = (filter) => {
      const q = originalFind(filter);
      return {
        toArray: async () => {
          const rows = await q.toArray();
          if (!tampered) {
            tampered = true;
            conn.data.get('partners').find((r) => String(r._id) === 'p-dup').name = 'Người dùng vừa tự đổi tên';
          }
          return rows;
        },
      };
    };
    return c;
  };

  const res = await up(conn);
  assert.equal(conn.data.get('partners').find((r) => String(r._id) === 'p-dup').name, 'Người dùng vừa tự đổi tên');
  assert.equal(res.renamed, 1, 'chỉ bản còn lại được đổi');
});

test('_id chuỗi vẫn khớp ObjectId của docs (asId dùng conn.base.Types.ObjectId)', async () => {
  const conn = fakeConn(seed());
  conn.data.get('partners').forEach((r) => (r._id = new FakeOid(r._id)));
  const res = await up(conn);
  assert.equal(res.renamed, 2);
});
