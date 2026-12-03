import { describe, expect, it } from 'vitest';
import { internalPartnerName, partnerCompanySuffix, partnerLabelOf } from '../src/text/index.js';

describe('internalPartnerName — đối tác "Công ty trong tập đoàn"', () => {
  it('giữ "Công ty · Tên tài khoản" khi chủ TK có tên riêng (phân biệt nhiều TK cùng công ty)', () => {
    expect(internalPartnerName('Công ty A', 'TK lương', 'VCB')).toBe('Công ty A · TK lương');
  });

  it('chủ TK trùng tên công ty (quy định ngân hàng VN) ⇒ thay bằng tên ngân hàng, không lặp hai lần', () => {
    expect(internalPartnerName('Công ty TNHH Xây dựng Minh Phúc', 'Công ty TNHH Xây dựng Minh Phúc', 'Vietcombank')).toBe(
      'Công ty TNHH Xây dựng Minh Phúc · Vietcombank',
    );
  });

  it('chênh hoa thường / khoảng trắng vẫn coi là trùng; tên NH trùng tên công ty ⇒ chỉ tên công ty', () => {
    expect(internalPartnerName('Công ty A', 'CÔNG   TY  a', 'Công ty A')).toBe('Công ty A');
    expect(internalPartnerName('Công ty A')).toBe('Công ty A');
  });

  it('tên NH/quỹ có chứa tên công ty nhưng vẫn thêm thông tin ⇒ giữ nguyên phần đó', () => {
    expect(internalPartnerName('Công ty A', 'Công ty A', 'Quỹ tiền mặt Công ty A')).toBe('Công ty A · Quỹ tiền mặt Công ty A');
  });

  it('tên ngân hàng trùng tên công ty ⇒ không lặp', () => {
    expect(internalPartnerName('Công ty A', '', 'Công ty A')).toBe('Công ty A');
  });
});

describe('partnerCompanySuffix / partnerLabelOf — không lặp tên công ty khi hiển thị', () => {
  const internal = { name: 'Công ty A · Vietcombank', company_name: 'Công ty A' };

  it('không nối hậu số khi tên đối tác đã chứa tên công ty', () => {
    expect(partnerCompanySuffix(internal)).toBe('');
    expect(partnerLabelOf(internal)).toBe('Công ty A · Vietcombank');
  });

  it('bản ghi cũ còn tên ghép trùng cũng không nối thêm', () => {
    expect(partnerLabelOf({ name: 'Công ty A · Công ty A', company_name: 'Công ty A' })).toBe('Công ty A · Công ty A');
  });

  it('nối tên công ty khi tên chưa có (đối tác thường, xem toàn tập đoàn)', () => {
    expect(partnerLabelOf({ name: 'Khách hàng B', company_name: 'Công ty A' })).toBe('Khách hàng B · Công ty A');
    expect(partnerLabelOf({ name: 'Khách hàng B', company_name: 'Công ty A' }, false)).toBe('Khách hàng B');
  });

  it('tên công ty quá ngắn khớp nhầm trong tên đối tác ⇒ vẫn nối (chỉ bỏ khi đủ đặc trưng hoặc trùng hẳn)', () => {
    expect(partnerLabelOf({ name: 'Công ty ABC Production', company_name: 'AB' })).toBe('Công ty ABC Production · AB');
    expect(partnerLabelOf({ name: 'AB', company_name: 'AB' })).toBe('AB');
  });

  it('bỏ qua khi thiếu tên công ty', () => {
    expect(partnerLabelOf({ name: 'Khách hàng B', company_name: null })).toBe('Khách hàng B');
    expect(partnerLabelOf({ name: 'Khách hàng B', company_name: '   ' })).toBe('Khách hàng B');
  });
});
