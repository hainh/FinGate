/**
 * Chi chờ duyệt (CHI-04, docs/03_screens.md): danh sách ghim MỌI bước pending.* — không chỉ một bước.
 */
import { describe, expect, it } from 'vitest';
import { STATUS_KEYS } from '@fingate/shared';
import { laneExportQuery, PENDING_APPROVAL_STATUSES, type Swimlane } from './documents.tsx';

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
});
