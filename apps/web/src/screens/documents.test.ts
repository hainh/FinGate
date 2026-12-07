/**
 * Chi chờ duyệt (CHI-04, docs/03_screens.md): danh sách ghim MỌI bước pending.* — không chỉ một bước.
 */
import { describe, expect, it } from 'vitest';
import { STATUS_KEYS } from '@fingate/shared';
import { createdMonthLabel, laneExportQuery, PENDING_APPROVAL_STATUSES, recentMonthOptions, type Swimlane } from './documents.tsx';

describe('PENDING_APPROVAL_STATUSES — chờ duyệt gồm đủ các cấp', () => {
  it('bằng đúng tập pending.* của registry trạng thái', () => {
    const registry = STATUS_KEYS.filter((k) => k.startsWith('pending.')).sort();
    expect(registry.length).toBeGreaterThan(1);
    expect([...PENDING_APPROVAL_STATUSES].sort()).toEqual(registry);
  });
});

describe('laneExportQuery — Excel theo đúng bảng swimlane', () => {
  const lane: Swimlane = { key: 'cho-chi', title: 'Đã duyệt — chờ chi', statuses: ['approved', 'processing'] };
  const filters = {
    kind: 'spend',
    q: 'ABC',
    mine: 'created' as const,
    partner_id: 'p1',
    tag_ids: ['t1', 't2'],
    overdue_only: 'true' as const,
    // phần của bảng ĐANG XEM, không được sang file xuất
    status: 'paid',
    sort: '-created_at',
    page: 3,
    limit: 50,
  };

  it('giữ nguyên bộ lọc chung của màn + trạng thái của khối', () => {
    expect(laneExportQuery(filters, lane, '-amount')).toMatchObject({
      kind: 'spend',
      q: 'ABC',
      mine: 'created',
      partner_id: 'p1',
      tag_ids: ['t1', 't2'],
      overdue_only: 'true',
      status: ['approved', 'processing'],
    });
  });

  it('sort theo CỘT ĐÃ CHỌN của khối, không dùng sort của URL/màn', () => {
    expect(laneExportQuery(filters, lane, 'planned_date').sort).toBe('planned_date');
  });

  it('không kèm page/limit — file phải có MỌI kết quả, không chỉ một trang', () => {
    const q = laneExportQuery(filters, lane, '-amount');
    expect(q).not.toHaveProperty('page');
    expect(q).not.toHaveProperty('limit');
  });

  it('bộ lọc THÁNG TẠO của màn cũng đi theo file Excel (file không rộng hơn bảng)', () => {
    const q = laneExportQuery({ ...filters, created_month: '2026-09' }, lane, '-created_at');
    expect(q.created_month).toBe('2026-09');
    // không chọn tháng → không gửi tham số
    expect(laneExportQuery(filters, lane, '-created_at').created_month).toBeUndefined();
  });
});

describe('recentMonthOptions — ô chọn NGÀY TẠO chỉ có 6 tháng gần nhất', () => {
  it('6 giá trị, mới nhất trước, đúng định dạng YYYY-MM (không có ngày lẻ)', () => {
    const opts = recentMonthOptions(6, '2026-12-07');
    expect(opts.map((o) => o.value)).toEqual(['2026-12', '2026-11', '2026-10', '2026-09', '2026-08', '2026-07']);
    for (const o of opts) expect(o.value).toMatch(/^\d{4}-(0[1-9]|1[0-2])$/);
  });

  it('lùi qua năm đúng', () => {
    expect(recentMonthOptions(6, '2026-02-15').map((o) => o.value)).toEqual([
      '2026-02',
      '2026-01',
      '2025-12',
      '2025-11',
      '2025-10',
      '2025-09',
    ]);
  });

  it('nhãn hiển thị "Tháng MM/YYYY"', () => {
    expect(recentMonthOptions(2, '2026-12-07').map((o) => o.label)).toEqual(['Tháng 12/2026', 'Tháng 11/2026']);
    expect(createdMonthLabel('2026-01')).toBe('Tháng 01/2026');
  });

  it('mặc định 6 tháng tính từ hôm nay (giờ VN)', () => {
    const opts = recentMonthOptions();
    expect(opts).toHaveLength(6);
    expect(opts[0]!.value).toMatch(/^\d{4}-(0[1-9]|1[0-2])$/);
  });
});
