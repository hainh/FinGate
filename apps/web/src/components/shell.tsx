/**
 * FinGate web — FgAppShell (DS §5.1 rail 240/72 + header 64; §5.4 mobile).
 *
 * Mobile <768: rail chỉ còn 5 mục approval-first (Tiền · Cần duyệt · Cảnh báo · Đáo hạn · Dòng tiền).
 * Rail là vùng điều khiển chính; nội dung cuộn độc lập.
 */

import { startTransition, useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link, NavLink, useLocation, useNavigate } from 'react-router';
import { useIsFetching } from '@tanstack/react-query';
import { LoadingOutlined } from '@ant-design/icons';
import { Badge, Checkbox, Dropdown, Input } from 'antd';
import { useAuth, useUi, SCOPE_ALL } from '../app/store.tsx';
import { useBadges, useUnreadCount } from '../app/queries.ts';
import { apiData, openDownload } from '../app/api.ts';
import { FgButton, FgText } from './primitives.tsx';
import { useToast } from './pagekit.tsx';
import { usePageTitle } from '../lib/page-title.ts';
import { FgMobileOnboardingBar } from './mobile-onboarding.tsx';

interface NavItem {
  to: string;
  label: string;
  glyph: string;
  /** Một quyền hoặc nhiều quyền (hiện nếu có BẤT KỲ quyền nào trong danh sách). */
  perm?: string | string[];
  badge?: 'awaiting' | 'unread';
  mobile?: boolean;
  /** Nhãn "Đang phát triển" — tính năng chưa hoàn thiện. */
  dev?: boolean;
  match?: string[]; // đường dẫn con cùng nhóm
}

const NAV: NavItem[] = [
  { to: '/dashboard', label: 'Tổng quan', glyph: '◧', mobile: true, perm: 'doc:read', match: ['/dashboard', '/hom-nay'] },
  { to: '/cho-toi-duyet', label: 'Chờ tôi duyệt', glyph: '✍', badge: 'awaiting', mobile: true, perm: ['approval:act', 'payment:mark'], match: ['/cho-toi-duyet', '/toi-da-duyet', '/can-bo-sung'] },
  { to: '/can-xu-ly', label: 'Cần xử lý', glyph: '⚑', badge: 'unread', mobile: true, perm: 'doc:read', match: ['/can-xu-ly'] },
  // v2 §12 — cảnh báo (loại mới: quy trình tự động lỗi, phiếu nguồn huỷ khi đối tượng sinh đã có tiền).
  { to: '/canh-bao', label: 'Cảnh báo', glyph: '⚠', mobile: true, perm: 'doc:read', match: ['/canh-bao'] },
  { to: '/chi', label: 'Chi', glyph: '↗', mobile: true, perm: 'doc:read', match: ['/chi', '/ho-so/chi'] },
  { to: '/thu', label: 'Thu', glyph: '↙', mobile: true, perm: 'doc:read', match: ['/thu', '/ho-so/thu'] },
  { to: '/ngan-hang/taikhoan', label: 'Tài khoản tiền', glyph: '▤', mobile: true, perm: 'bank:read', match: ['/ngan-hang', '/ngan-hang/taikhoan', '/ngan-hang/chuyen-noi-bo', '/ho-so/noi-bo'] },
  { to: '/ngan-hang/khoan-vay', label: 'Nợ ngân hàng', glyph: '⌂', mobile: true, perm: 'loan:read', match: ['/ngan-hang/khoan-vay'] },
  { to: '/ngan-hang/dao-han', label: 'Đáo hạn', glyph: '⧗', mobile: true, perm: 'loan:read', dev: true, match: ['/ngan-hang/dao-han', '/ho-so/dao-han'] },
  { to: '/cong-no', label: 'Công nợ', glyph: '≡', mobile: true, perm: 'debt:read', match: ['/cong-no'] },
  { to: '/doi-tac', label: 'Đối tác', glyph: '⚭', mobile: true, perm: 'partner:read', match: ['/doi-tac'] },
  { to: '/dong-tien', label: 'Dòng tiền', glyph: '∿', mobile: true, perm: 'forecast:read', match: ['/dong-tien'] },
  { to: '/baocao', label: 'Báo cáo', glyph: '☰', mobile: true, perm: 'report:view', dev: true, match: ['/baocao'] },
  { to: '/ban-tin/ngay', label: 'Bản tin', glyph: '✉', mobile: true, perm: 'report:view', match: ['/ban-tin'] },
  // Ai được vào BẤT KỲ tab Quản trị nào đều thấy mục này: đây là HỢP các quyền của ADMIN_TABS
  // (screens/admin.tsx) — nhân sự · công ty · ma trận · ngưỡng · chi định kỳ · tự động · tag · audit · sao lưu.
  // KTT sau khi bỏ quyền nhân sự vẫn giữ `audit:read` → vẫn xem được audit log.
  {
    to: '/quantri',
    label: 'Quản trị',
    glyph: '⚙',
    mobile: true,
    perm: ['hr:invite', 'admin:settings', 'admin:matrix', 'audit:read', 'admin:backup', 'tag:manage', 'automation:config', 'doc:create'],
    match: ['/quantri'],
  },
  // v2 §13 — quản lý tag theo công ty (KTT): nằm ngay dưới khu Quản trị, chỉ hiện với tag:manage.
  { to: '/quantri/tags', label: 'Quản lý tag', glyph: '#', perm: 'tag:manage', match: ['/quantri/tags'] },
];

/**
 * Bộ lọc trên URL gắn với công ty: tag và đối tác thuộc danh bạ riêng của từng công ty (v2 §5, §6.2),
 * nên đổi phạm vi thì phải bỏ đi, không áp dụng cho công ty mới.
 */
export const COMPANY_FILTER_PARAMS = ['tag_ids', 'partner_id'] as const;

/**
 * Chuỗi query (có `?`) sau khi bỏ bộ lọc theo công ty. Trả về `null` khi URL không có bộ lọc nào cần bỏ.
 */
export function dropCompanyFilterParams(search: string): string | null {
  const params = new URLSearchParams(search);
  if (!COMPANY_FILTER_PARAMS.some((k) => params.has(k))) return null;
  for (const k of COMPANY_FILTER_PARAMS) params.delete(k);
  const qs = params.toString();
  return qs ? `?${qs}` : '';
}

/**
 * true sau khi `active` giữ nguyên liên tục `delay` ms — dùng để tránh nhấp nháy
 * chỉ báo khi request ngắn.
 */
function useDelayedFlag(active: boolean, delay = 500): boolean {
  const [on, setOn] = useState(false);
  useEffect(() => {
    if (!active) {
      setOn(false);
      return;
    }
    const t = setTimeout(() => setOn(true), delay);
    return () => clearTimeout(t);
  }, [active, delay]);
  return on;
}

/** chỉ báo tải toàn cục trên header — ô kích thước cố định nên không đẩy layout. */
function FgFetchIndicator(): ReactNode {
  const fetching = useIsFetching();
  const show = useDelayedFlag(fetching > 0, 500);
  return (
    <span
      aria-live="polite"
      aria-label={show ? 'Đang cập nhật dữ liệu' : undefined}
      style={{ width: 20, height: 20, display: 'grid', placeItems: 'center', color: 'var(--fg-text-muted)', flex: 'none' }}
    >
      {show ? <LoadingOutlined spin aria-hidden /> : null}
    </span>
  );
}

export function FgAppShell({ children }: { children: ReactNode }): ReactNode {
  const { me, can, logout, scope, setScope } = useAuth();
  const { theme, setTheme, resolved, density, setDensity, alwaysCards, setAlwaysCards, neat, setNeat } = useUi();
  const [collapsed, setCollapsed] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const location = useLocation();
  const navigate = useNavigate();
  const { data: badges } = useBadges();
  const { data: unread } = useUnreadCount();
  const { message } = useToast();
  const [backupBusy, setBackupBusy] = useState(false);

  useEffect(() => setMobileOpen(false), [location.pathname]);

  /** ADM-14 — tạo bản sao lưu ngay rồi mở link tải (nút ở sidebar). */
  const runBackup = async (): Promise<void> => {
    setBackupBusy(true);
    try {
      const created = await apiData<{ file: string }>('/system/backups', { method: 'POST', body: {} });
      message.success('Đã tạo bản sao lưu — đang tải về…');
      openDownload(`/system/backups/${encodeURIComponent(created.file)}`);
    } catch (e) {
      const problem = (e as { problem?: { title?: string; detail?: string } }).problem;
      message.error(problem?.detail ?? problem?.title ?? 'Không tạo được bản sao lưu');
    } finally {
      setBackupBusy(false);
    }
  };

  const [viewportW, setViewportW] = useState(() => (typeof window !== 'undefined' ? window.innerWidth : 1440));
  useEffect(() => {
    const h = () => setViewportW(window.innerWidth);
    window.addEventListener('resize', h);
    return () => window.removeEventListener('resize', h);
  }, []);
  const isMobile = viewportW < 768;
  // <1024: rail thành overlay (khớp breakpoint CSS @media max-width 1023) — nút ☰ mở/đóng overlay.
  const isOverlay = viewportW < 1024;

  // Đóng overlay khi bấm Esc hoặc khi rời chế độ overlay (phóng to cửa sổ).
  useEffect(() => {
    if (!isOverlay || !mobileOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMobileOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOverlay, mobileOpen]);
  useEffect(() => {
    if (!isOverlay) setMobileOpen(false);
  }, [isOverlay]);
  const items = useMemo(() => {
    const visible = NAV.filter((n) => !n.perm || (Array.isArray(n.perm) ? n.perm.some((p) => can(p)) : can(n.perm)));
    if (!isMobile) return visible;
    return visible.filter((n) => n.mobile);
  }, [isMobile, can]);

  // Mục menu đang active = mục có tiền tố `match` dài nhất khớp path hiện tại (khớp theo SEGMENT).
  // Dùng match thay cho NavLink isActive để giữ active cả ở màn con (chi tiết/tạo: /ho-so/*, /cong-no/phieu/*…).
  const activeTo = useMemo(() => {
    const path = location.pathname;
    let best: string | null = null;
    let bestLen = -1;
    for (const n of items) {
      for (const m of n.match ?? [n.to]) {
        if ((path === m || path.startsWith(`${m}/`)) && m.length > bestLen) {
          bestLen = m.length;
          best = n.to;
        }
      }
    }
    return best;
  }, [items, location.pathname]);

  const badgeCount = (b?: string): number =>
    b === 'awaiting' ? (badges?.counts?.awaiting_me ?? 0) : b === 'unread' ? (unread?.count ?? 0) : 0;

  const companies = me?.companies ?? [];
  const assignments = me?.assignments ?? [];

  /**
   * Đổi phạm vi dữ liệu. Bộ lọc tag/đối tác trên URL được bỏ CÙNG LÚC với phạm vi (một lần render nhờ
   * transition), để danh sách và dashboard không gửi tag/đối tác của công ty cũ cho công ty mới.
   */
  const changeScope = (next: string): void => {
    const search = next === scope ? null : dropCompanyFilterParams(location.search);
    startTransition(() => {
      setScope(next);
      if (search !== null) navigate({ pathname: location.pathname, search }, { replace: true });
    });
  };

  return (
    <div className="fg-shell">
      <div
        className="fg-rail-backdrop"
        data-open={isOverlay && mobileOpen ? 'true' : 'false'}
        aria-hidden
        onClick={() => setMobileOpen(false)}
      />
      <aside className="fg-rail" data-collapsed={collapsed && !isOverlay ? 'true' : 'false'} data-mobile-open={mobileOpen ? 'true' : 'false'} aria-label="Điều hướng chính">
        <div className="fg-rail-logo">
          <span className="fg-rail-mark" aria-hidden>F</span>
          <span style={{ display: collapsed && !isOverlay ? 'none' : undefined }}>FinGate</span>
          {isOverlay ? (
            <button
              type="button"
              className="fg-rail-close"
              aria-label="Đóng menu"
              onClick={() => setMobileOpen(false)}
            >
              ✕
            </button>
          ) : null}
        </div>
        <nav className="fg-rail-nav">
          {items.map((n) => (
            <NavLink
              key={n.to}
              to={n.to}
              className={'fg-rail-item' + (n.to === activeTo ? ' fg-rail-item-active' : '')}
              aria-current={n.to === activeTo ? 'page' : undefined}
              title={collapsed ? n.label : undefined}
            >
              <span className="fg-rail-icon" aria-hidden>
                {n.glyph}
              </span>
              <span style={{ display: collapsed && !isOverlay ? 'none' : undefined }}>{n.label}</span>
              {n.dev ? (
                collapsed && !isOverlay ? (
                  <span className="fg-rail-dev-dot" title="Đang phát triển" aria-label="Đang phát triển" />
                ) : (
                  <span className="fg-rail-dev">Đang phát triển</span>
                )
              ) : null}
              {badgeCount(n.badge) > 0 ? (
                <span className="fg-rail-badge" aria-label={`${badgeCount(n.badge)} mục chờ`}>
                  {badgeCount(n.badge)}
                </span>
              ) : null}
            </NavLink>
          ))}
        </nav>
        {can('admin:backup') ? (
          <div style={{ padding: 'var(--fg-space-3)', display: collapsed && !isOverlay ? 'none' : undefined }}>
            <FgButton variant="soft" block loading={backupBusy} onClick={() => void runBackup()} aria-label="Sao lưu & tải dữ liệu">
              ⤓ Sao lưu &amp; tải về
            </FgButton>
          </div>
        ) : null}
        <div style={{ padding: 'var(--fg-space-3)', display: collapsed && !isOverlay ? 'none' : undefined }}>
          <FgText style="caption" color="muted">
            Nghiệp vụ {badges?.business_date ?? '—'}
          </FgText>
        </div>
      </aside>

      <div className="fg-main-wrap" data-collapsed={collapsed && !isOverlay ? 'true' : 'false'}>
        {/* PWA trên điện thoại: bắt buộc cài thành app + bật thông báo — nằm TRÊN cả header (docs/07 §7). */}
        <FgMobileOnboardingBar />
        <header className="fg-header" data-fg="header">
          <FgButton
            variant="ghost"
            aria-label={isOverlay ? 'Mở menu' : 'Thu gọn menu'}
            aria-expanded={isOverlay ? mobileOpen : undefined}
            onClick={() => (isOverlay ? setMobileOpen((v) => !v) : setCollapsed((v) => !v))}
          >
            ☰
          </FgButton>

          {/* FgScopeSwitcher (OVL-10) */}
          <Dropdown
            menu={{
              items: [
                ...(me?.scope.all ? [{ key: SCOPE_ALL, label: 'Toàn tập đoàn' }] : []),
                ...companies.map((c) => ({ key: c.company_id, label: `${c.company_code} · ${c.company_name}` })),
              ],
              selectable: true,
              selectedKeys: [scope],
              onSelect: ({ key }) => {
                changeScope(key);
                message.info('Đã đổi phạm vi dữ liệu — mọi số liệu vừa tải lại');
              },
            }}
            trigger={['click']}
          >
            <button
              type="button"
              style={{
                all: 'unset',
                cursor: 'pointer',
                padding: '6px 12px',
                borderRadius: 'var(--fg-radius-md)',
                border: '1px solid var(--fg-border-default)',
                fontWeight: 500,
              }}
              aria-label="Phạm vi dữ liệu"
            >
              <span aria-hidden style={{ marginRight: 6 }}>▣</span>
              {scope === SCOPE_ALL ? 'Toàn tập đoàn' : companies.find((c) => c.company_id === scope)?.company_code ?? 'Công ty'}
            </button>
          </Dropdown>

          <span style={{ flex: 1 }} />

          <FgFetchIndicator />

          <Input.Search
            placeholder="Tìm mã hồ sơ, nội dung…"
            style={{ width: 220 }}
            className="fg-hide-mobile"
            aria-label="Tìm kiếm toàn cục"
            onSearch={(q) => q.trim() && navigate(`/tim-kiem?q=${encodeURIComponent(q)}`)}
          />

          {/* ≤1023px bảng đã luôn ở dạng card — chỉ cần lựa chọn trên desktop. */}
          {!isOverlay ? (
            <Checkbox checked={alwaysCards} onChange={(e) => setAlwaysCards(e.target.checked)} style={{ whiteSpace: 'nowrap' }}>
              Dạng thẻ
            </Checkbox>
          ) : null}

          <Checkbox checked={neat} onChange={(e) => setNeat(e.target.checked)} style={{ whiteSpace: 'nowrap' }}>
            Gọn gàng
          </Checkbox>

          <Link to="/cho-toi-duyet" aria-label="Chờ tôi duyệt" style={{ color: 'var(--fg-text-secondary)' }}>
            <Badge count={badges?.counts?.awaiting_me ?? 0} size="small" offset={[2, -2]}>
              <span style={{ fontSize: 18 }}>✉</span>
            </Badge>
          </Link>

          <FgButton
            variant="ghost"
            aria-label={resolved === 'dark' ? 'Chuyển nền sáng' : 'Chuyển nền tối'}
            onClick={() => setTheme(resolved === 'dark' ? 'light' : 'dark')}
          >
            {resolved === 'dark' ? '☀' : '☾'}
          </FgButton>
          <Dropdown
            menu={{
              items: [
                { key: 'p', label: 'Cá nhân & cài đặt', onClick: () => navigate('/ca-nhan') },
                {
                  key: 'd',
                  label: `Độ đặc: ${density === 'compact' ? 'Dày' : 'Thoáng'}`,
                  onClick: () => setDensity(density === 'compact' ? 'comfortable' : 'compact'),
                },
                { key: 't', label: `Chủ đề: ${theme === 'system' ? 'Theo hệ thống' : theme === 'dark' ? 'Tối' : 'Sáng'}`, onClick: () => setTheme(theme === 'light' ? 'dark' : theme === 'dark' ? 'system' : 'light') },
                { type: 'divider' as const },
                { key: 'o', label: 'Đăng xuất', onClick: () => void logout() },
              ],
            }}
          >
            <button type="button" style={{ all: 'unset', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 8 }} aria-label="Tài khoản">
              <span
                aria-hidden
                style={{
                  width: 32,
                  height: 32,
                  borderRadius: 'var(--fg-radius-full)',
                  background: 'var(--fg-action-soft-bg)',
                  color: 'var(--fg-action-soft-text)',
                  display: 'grid',
                  placeItems: 'center',
                  fontWeight: 600,
                }}
              >
                {me?.display_name?.[0] ?? '?'}
              </span>
              <span className="fg-hide-mobile" style={{ textAlign: 'start' }}>
                <FgText style="bodyS" strong>
                  {me?.display_name}
                </FgText>
                <br />
                <FgText style="caption" color="muted">
                  {assignments.find((a) => a.company_id === (scope === SCOPE_ALL ? me?.scope.active_company_id : scope))?.role_label ?? me?.entitlements.role}
                </FgText>
              </span>
            </button>
          </Dropdown>
        </header>

        <main className="fg-content" data-fg="content" id="fg-main">
          {children}
        </main>
      </div>
    </div>
  );
}

/** tiêu đề trang chuẩn §5.3 + meta scope/thời điểm. */
export function FgPageHeader({ title, meta, actions }: { title: string; meta?: ReactNode; actions?: ReactNode }): ReactNode {
  const { me } = useAuth();
  // Tiêu đề tab = tiêu đề màn (cụ thể theo bản ghi: mã phiếu, tên đối tác…), ghi đè mặc định theo route.
  usePageTitle(title);
  return (
    <div className="fg-page-head">
      <div>
        <h1 className="fg-page-title">{title}</h1>
        <div className="fg-page-meta">
          {meta ?? (
            <>
              Phạm vi: {me?.scope.all ? 'Toàn tập đoàn' : 'Công ty hiện tại'} · Ngày nghiệp vụ {new Date().toLocaleDateString('vi-VN')}
            </>
          )}
        </div>
      </div>
      {actions ? <div style={{ display: 'flex', gap: 'var(--fg-space-3)' }}>{actions}</div> : null}
    </div>
  );
}
