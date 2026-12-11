/**
 * Chuyển nội bộ của phiếu chi có đối tác "Công ty trong tập đoàn" trỏ TK Tập đoàn (v2 §35 → §36).
 *
 * TK Tập đoàn không có `company_id` (`is_group = true`) nhưng thuộc pháp nhân Tập đoàn (`companies.is_group`):
 * `resolveTransferTarget` phải nhận nó làm TK nhận của công ty Tập đoàn — trước đây bị chặn
 * "Tài khoản nhận không thuộc công ty nhận hoặc đã đóng" khi lưu và khi gửi duyệt.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const GROUP = 'a'.repeat(24); // pháp nhân Tập đoàn
const CO = 'b'.repeat(24); // công ty con lập phiếu chi
const CO2 = 'c'.repeat(24); // công ty con nhận tiền
const CO3 = 'd'.repeat(24); // công ty con khác
const SRC = 'e'.repeat(24); // TK nguồn của CO
const GROUP_ACC = 'f'.repeat(24); // TK Tập đoàn đang hoạt động
const GROUP_ACC_CLOSED = '1'.repeat(24); // TK Tập đoàn đã đóng
const CO2_ACC = '2'.repeat(24); // TK của CO2

const P_GROUP = '3'.repeat(24); // đối tác → TK Tập đoàn
const P_GROUP_CLOSED = '4'.repeat(24); // đối tác → TK Tập đoàn đã đóng
const P_CO2 = '5'.repeat(24); // đối tác → TK của CO2
const P_GROUP_ON_CO2 = '6'.repeat(24); // đối tác công ty CO2 nhưng trỏ TK Tập đoàn (lệch)
const P_CO2_ACC_ON_CO3 = '7'.repeat(24); // đối tác công ty CO3 nhưng trỏ TK của CO2 (lệch)

type Row = Record<string, unknown>;
let companies: Record<string, Row> = {};
let accounts: Record<string, Row> = {};
let partners: Record<string, Row> = {};

vi.mock('../../db/models.ts', () => ({
  Models: {
    Partner: {
      findOne: (filter: { _id?: string }) => ({ select: () => ({ lean: async () => partners[String(filter._id)] ?? null }) }),
    },
    BankAccount: {
      findById: (id: string) => ({ select: () => ({ lean: async () => accounts[String(id)] ?? null }) }),
    },
    Company: {
      findById: (id: string) => ({ select: () => ({ lean: async () => companies[String(id)] ?? null }) }),
      findOne: () => ({ select: () => ({ lean: async () => Object.values(companies).find((c) => c.is_group) ?? null }) }),
    },
  },
}));

import { resolveTransferTarget } from './refs.ts';

const codeOf = async (run: () => Promise<unknown>): Promise<string> => {
  try {
    await run();
    return '';
  } catch (err) {
    return String((err as { code?: string }).code ?? '');
  }
};

const internalPartner = (id: string, companyId: string, accountId: string): Row => ({
  _id: id,
  type: 'internal',
  internal_company_id: companyId,
  internal_account_id: accountId,
  status: 'active',
});

function seed(): void {
  companies = {
    [GROUP]: { _id: GROUP, name: 'Tập đoàn', code: 'GROUP', is_group: true, status: 'active' },
    [CO]: { _id: CO, name: 'Công ty A', code: 'CTA', is_group: false, status: 'active' },
    [CO2]: { _id: CO2, name: 'Công ty B', code: 'CTB', is_group: false, status: 'active' },
    [CO3]: { _id: CO3, name: 'Công ty C', code: 'CTC', is_group: false, status: 'active' },
  };
  accounts = {
    [SRC]: { _id: SRC, company_id: CO, is_group: false, status: 'active' },
    [GROUP_ACC]: { _id: GROUP_ACC, company_id: null, is_group: true, status: 'active' },
    [GROUP_ACC_CLOSED]: { _id: GROUP_ACC_CLOSED, company_id: null, is_group: true, status: 'closed' },
    [CO2_ACC]: { _id: CO2_ACC, company_id: CO2, is_group: false, status: 'active' },
  };
  partners = {
    [P_GROUP]: internalPartner(P_GROUP, GROUP, GROUP_ACC),
    [P_GROUP_CLOSED]: internalPartner(P_GROUP_CLOSED, GROUP, GROUP_ACC_CLOSED),
    [P_CO2]: internalPartner(P_CO2, CO2, CO2_ACC),
    [P_GROUP_ON_CO2]: internalPartner(P_GROUP_ON_CO2, CO2, GROUP_ACC),
    [P_CO2_ACC_ON_CO3]: internalPartner(P_CO2_ACC_ON_CO3, CO3, CO2_ACC),
  };
}

/** Phiếu chi của CO lập, chọn đối tác `partnerId` (đích suy từ đối tác, không chọn tay). */
const spendTo = (partnerId: string) =>
  resolveTransferTarget({ companyId: CO, kind: 'spend', partnerId, target: null, previous: null, sourceAccountId: SRC });

describe('resolveTransferTarget — đối tác "Công ty trong tập đoàn" trỏ TK Tập đoàn', () => {
  beforeEach(seed);

  it('TK Tập đoàn (không có company_id) là TK nhận hợp lệ của công ty Tập đoàn', async () => {
    expect(await spendTo(P_GROUP)).toEqual({ company_id: GROUP, account_id: GROUP_ACC });
  });

  it('TK của công ty con nhận vẫn hợp lệ (không đổi hành vi)', async () => {
    expect(await spendTo(P_CO2)).toEqual({ company_id: CO2, account_id: CO2_ACC });
  });

  it('TK Tập đoàn đã đóng ⇒ vẫn chặn FG-VAL-001', async () => {
    expect(await codeOf(() => spendTo(P_GROUP_CLOSED))).toBe('FG-VAL-001');
  });

  it('TK Tập đoàn gắn với công ty con (công ty nhận không phải Tập đoàn) ⇒ chặn FG-VAL-001', async () => {
    expect(await codeOf(() => spendTo(P_GROUP_ON_CO2))).toBe('FG-VAL-001');
  });

  it('TK của công ty con khác công ty nhận ⇒ chặn FG-VAL-001', async () => {
    expect(await codeOf(() => spendTo(P_CO2_ACC_ON_CO3))).toBe('FG-VAL-001');
  });
});
