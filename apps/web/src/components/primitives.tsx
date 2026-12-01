/**
 * FinGate web — Fg* primitives (DS §6–7).
 *
 * Screen CHỈ import `Fg*` — không raw antd (antd là engine, Fg* là API — DS §12.3).
 * Mọi số tiền đi qua formatMoney/money (shared); mọi status qua STATUS_REGISTRY.
 */

import type { CSSProperties, ReactNode } from 'react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Alert, Button, Input, InputNumber, Select, Tooltip, Typography } from 'antd';
import type { ButtonProps, InputRef, RefSelectProps } from 'antd';
import dayjs from 'dayjs';
import {
  STATUS_REGISTRY,
  formatMoney,
  formatMoneyTyping,
  isStatusKey,
  money,
  moneyInputValue,
  parseMoneyInput,
  statusTone,
  type Money,
} from '@fingate/shared';
import { toneStyle } from '../app/theme.ts';
import { useUi } from '../app/store.tsx';

const { Text, Paragraph } = Typography;

/* ================= FgText (DS §6.2) ================= */

export type FgTextStyle =
  | 'display'
  | 'h1'
  | 'h2'
  | 'h3'
  | 'h4'
  | 'body'
  | 'bodyS'
  | 'caption'
  | 'overline'
  | 'numXl'
  | 'numL'
  | 'numM'
  | 'numS';

const styleVars: Record<FgTextStyle, CSSProperties> = {
  display: { fontSize: 'var(--fg-font-display-size)', lineHeight: 'var(--fg-font-display-line)', letterSpacing: 'var(--fg-tracking-display)', fontWeight: 600 },
  h1: { fontSize: 'var(--fg-font-h1-size)', lineHeight: 'var(--fg-font-h1-line)', letterSpacing: 'var(--fg-tracking-h2)', fontWeight: 600 },
  h2: { fontSize: 'var(--fg-font-h2-size)', lineHeight: 'var(--fg-font-h2-line)', letterSpacing: 'var(--fg-tracking-h2)', fontWeight: 600 },
  h3: { fontSize: 'var(--fg-font-h3-size)', lineHeight: 'var(--fg-font-h3-line)', fontWeight: 600 },
  h4: { fontSize: 'var(--fg-font-h4-size)', lineHeight: 'var(--fg-font-h4-line)', fontWeight: 600 },
  body: { fontSize: 'var(--fg-font-body-size)', lineHeight: 'var(--fg-font-body-line)' },
  bodyS: { fontSize: 'var(--fg-font-body-s-size)', lineHeight: 'var(--fg-font-body-s-line)' },
  caption: { fontSize: 'var(--fg-font-caption-size)', lineHeight: 'var(--fg-font-caption-line)' },
  overline: { fontSize: 'var(--fg-font-overline-size)', lineHeight: 'var(--fg-font-overline-line)', letterSpacing: 'var(--fg-tracking-overline)', textTransform: 'uppercase' },
  numXl: { fontSize: 'var(--fg-font-number-xl-size)', lineHeight: 'var(--fg-font-number-xl-line)', fontVariantNumeric: 'tabular-nums', fontWeight: 500 },
  numL: { fontSize: 'var(--fg-font-number-l-size)', lineHeight: 'var(--fg-font-number-l-line)', fontVariantNumeric: 'tabular-nums', fontWeight: 500 },
  numM: { fontSize: 'var(--fg-font-number-m-size)', lineHeight: 'var(--fg-font-number-m-line)', fontVariantNumeric: 'tabular-nums', fontWeight: 500 },
  numS: { fontSize: 'var(--fg-font-number-s-size)', lineHeight: 'var(--fg-font-number-s-line)', fontVariantNumeric: 'tabular-nums', fontWeight: 500 },
};

export type FgTextColor = 'primary' | 'secondary' | 'muted' | 'danger' | 'success' | 'link';

const colorVars: Record<FgTextColor, string> = {
  primary: 'var(--fg-text-primary)',
  secondary: 'var(--fg-text-secondary)',
  muted: 'var(--fg-text-muted)',
  danger: 'var(--fg-text-danger)',
  success: 'var(--fg-text-success)',
  link: 'var(--fg-text-link)',
};

export function FgText({
  style = 'body',
  color,
  strong,
  children,
  ellipsis,
  as,
}: {
  style?: FgTextStyle;
  color?: FgTextColor;
  strong?: boolean;
  children: ReactNode;
  ellipsis?: boolean;
  as?: 'span' | 'div';
}): ReactNode {
  const s: CSSProperties = { ...styleVars[style] };
  if (color) s.color = colorVars[color];
  if (strong) s.fontWeight = 600;
  const Comp = as === 'div' ? 'div' : 'span';
  return (
    <Comp style={s}>
      <Text ellipsis={ellipsis ? { tooltip: false } : undefined} style={{ color: 'inherit' }}>
        {children}
      </Text>
    </Comp>
  );
}

export function FgTitle({ level, children }: { level: 1 | 2 | 3 | 4; children: ReactNode }) {
  const style = (['h1', 'h2', 'h3', 'h4'] as FgTextStyle[])[level - 1];
  return (
    <div style={styleVars[style]} aria-level={level} role={level === 1 ? 'heading' : undefined}>
      {children}
    </div>
  );
}

export { Paragraph };

/* ================= FgButton (DS §6.1) ================= */

export type FgButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'text' | 'soft';

export type FgButtonExtra = { variant?: FgButtonVariant; touch?: boolean };

export function FgButton({
  variant = 'secondary',
  size,
  touch,
  ...props
}: Omit<ButtonProps, 'variant' | 'color'> & FgButtonExtra): ReactNode {
  // defensive: lazy chunk + HMR có thể tách bản store.tsx (dev) → context null, KHÔNG được sập cả cây
  const density = useUi()?.density;
  const map: Record<FgButtonVariant, Pick<ButtonProps, 'type' | 'danger' | 'htmlType'>> = {
    primary: { type: 'primary' },
    secondary: {},
    ghost: { type: 'text' },
    danger: { type: 'primary', danger: true },
    text: { type: 'link' },
    soft: { type: 'default' },
  };
  const style: CSSProperties = {};
  if (variant === 'soft') {
    style.background = 'var(--fg-action-soft-bg)';
    style.color = 'var(--fg-action-soft-text)';
    style.borderColor = 'var(--fg-action-soft-bg)';
  }
  if (touch) style.minHeight = 'var(--fg-touch-min)';
  return (
    <Button
      size={size ?? (density === 'compact' ? 'middle' : undefined)}
      style={style}
      {...map[variant]}
      {...props}
    />
  );
}

/* ================= FgCheckbox — ô tick có vùng chạm lớn (DS §5.4) ================= */

/**
 * Ô tick dùng cho chọn hàng loạt ở màn hình cảm ứng.
 *
 * Ô tick gốc 18px chỉ chạm được bằng chuột; ở đây `<label>` bọc ngoài có cạnh tối thiểu
 * `--fg-touch-min` (44px, DS §5.4) nên ngón tay bấm trúng cả vùng quanh ô vuông, không phải
 * nhắm đúng vào ô. Ô vuông bên trong vẫn 20px để hàng bảng không cao thêm.
 *
 * Nhãn luôn có: `ariaLabel` gán cho `<input>` (đọc lên vẫn là "Chọn PC-…"), còn nhãn ẩn chỉ
 * để bấm được vào cả vùng chạm.
 */
export function FgCheckbox({
  checked,
  onChange,
  ariaLabel,
  indeterminate = false,
  disabled = false,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  ariaLabel: string;
  indeterminate?: boolean;
  disabled?: boolean;
}): ReactNode {
  const ref = useRef<HTMLInputElement>(null);
  // `indeterminate` chỉ là thuộc tính của DOM, không có trong JSX → phải gán tay
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = indeterminate;
  }, [indeterminate]);
  return (
    <label
      className={`fg-check${disabled ? ' is-disabled' : ''}`}
      // click vào dòng/card mở hồ sơ: ô tick không được làm điều hướng luôn
      onClick={(e) => e.stopPropagation()}
    >
      <input
        ref={ref}
        type="checkbox"
        className="fg-check-input"
        aria-label={ariaLabel}
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
      />
    </label>
  );
}

/* ================= FgField / FgInput (DS §7.5) ================= */

export function FgField({
  label,
  help,
  error,
  required,
  hint,
  children,
  labelFor,
}: {
  label: ReactNode;
  help?: ReactNode;
  error?: string | null;
  required?: boolean;
  hint?: ReactNode;
  children: ReactNode;
  labelFor?: string;
}) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
      <label
        htmlFor={labelFor}
        style={{ fontSize: 'var(--fg-font-body-s-size)', color: 'var(--fg-text-secondary)', fontWeight: 500 }}
      >
        {label}
        {required ? ' *' : ''}
      </label>
      {children}
      {error ? (
        <span role="alert" style={{ fontSize: 'var(--fg-font-caption-size)', color: 'var(--fg-status-danger-text)' }}>
          {error}
        </span>
      ) : help ? (
        <span style={{ fontSize: 'var(--fg-font-caption-size)', color: 'var(--fg-text-muted)' }}>{help}</span>
      ) : hint ? (
        <span style={{ fontSize: 'var(--fg-font-caption-size)', color: 'var(--fg-text-muted)' }}>{hint}</span>
      ) : null}
    </div>
  );
}

export function FgInput(props: React.ComponentProps<typeof Input>): ReactNode {
  return <Input {...props} />;
}

export function FgPassword(props: React.ComponentProps<typeof Input.Password>): ReactNode {
  return <Input.Password {...props} />;
}

export function FgTextarea(props: React.ComponentProps<typeof Input.TextArea>): ReactNode {
  return <Input.TextArea autoSize={{ minRows: 2 }} {...props} />;
}

export interface FgSelectOption {
  value: string;
  label: ReactNode;
}

export function FgSelect({
  options,
  value,
  onChange,
  placeholder,
  allowClear,
  style,
  ariaLabel,
  size,
  disabled,
}: {
  options: FgSelectOption[];
  value?: string;
  onChange?: (v?: string) => void;
  placeholder?: string;
  allowClear?: boolean;
  style?: CSSProperties;
  ariaLabel?: string;
  size?: 'small' | 'middle' | 'large';
  disabled?: boolean;
}): ReactNode {
  return (
    <Select
      aria-label={ariaLabel}
      options={options}
      value={value || undefined}
      onChange={(v) => onChange?.(v)}
      placeholder={placeholder}
      allowClear={allowClear}
      style={{ minWidth: 140, ...style }}
      size={size}
      disabled={disabled}
    />
  );
}

/**
 * FgFreeSelect — SINGLE select "chọn item đã có HOẶC nhập mới": gõ giá trị chưa tồn tại
 * thì hiện thêm lựa chọn "Thêm mới: …" và chọn nó. Dùng cho `payee_name`: các item có sẵn
 * lấy từ mọi phiếu đã lưu, người dùng vẫn nhập được đối tượng mới (một giá trị duy nhất).
 */
export function FgFreeSelect({
  options,
  value,
  onChange,
  placeholder,
  allowClear = true,
  style,
  ariaLabel,
  size,
  disabled,
  loading,
}: {
  options: FgSelectOption[];
  value?: string;
  onChange?: (v: string) => void;
  placeholder?: string;
  allowClear?: boolean;
  style?: CSSProperties;
  ariaLabel?: string;
  size?: 'small' | 'middle' | 'large';
  disabled?: boolean;
  loading?: boolean;
}): ReactNode {
  const [search, setSearch] = useState('');
  const ref = useRef<RefSelectProps>(null);
  const canAdd = search.trim().length > 0 && !options.some((o) => o.value.toLowerCase() === search.trim().toLowerCase());
  // Giữ NGUYÊN ký tự người dùng gõ (kể cả dấu cách, ký tự đặc biệt) làm giá trị item mới.
  const merged: FgSelectOption[] = [
    ...options,
    ...(canAdd ? [{ value: search, label: `Thêm mới: “${search}”` }] : []),
  ];
  const commit = (v: string) => {
    setSearch('');
    onChange?.(v);
    ref.current?.blur();
  };
  return (
    <Select
      ref={ref}
      aria-label={ariaLabel}
      options={merged}
      value={value || undefined}
      onChange={(v: string) => commit(v ?? '')}
      onSearch={setSearch}
      onOpenChange={(open) => {
        if (!open) setSearch('');
      }}
      // Enter khi chưa highlight option nào → lấy đúng chuỗi vừa gõ làm item mới (mọi ký tự).
      onInputKeyDown={(e) => {
        if (e.key !== 'Enter') return;
        const raw = (e.target as HTMLInputElement).value;
        if (!raw || raw.trim().length === 0) return;
        if (document.querySelector('.ant-select-item-option-active')) return; // để antd chọn option đang highlight
        e.preventDefault();
        const exact = options.find((o) => o.value.toLowerCase() === raw.toLowerCase());
        commit(exact ? exact.value : raw);
      }}
      filterOption={(input, option) => String(option?.value ?? '').toLowerCase().includes(input.toLowerCase())}
      placeholder={placeholder}
      allowClear={allowClear}
      showSearch
      style={{ minWidth: 140, ...style }}
      size={size}
      disabled={disabled}
      loading={loading}
    />
  );
}

export function FgMultiSelect({
  options,
  value = [],
  onChange,
  placeholder,
  allowClear = true,
  style,
  ariaLabel,
  size,
  disabled,
  loading,
}: {
  options: FgSelectOption[];
  value?: string[];
  onChange?: (v: string[]) => void;
  placeholder?: string;
  allowClear?: boolean;
  style?: CSSProperties;
  ariaLabel?: string;
  size?: 'small' | 'middle' | 'large';
  disabled?: boolean;
  loading?: boolean;
}): ReactNode {
  return (
    <Select
      mode="multiple"
      aria-label={ariaLabel}
      options={options}
      value={value}
      onChange={(v: string[]) => onChange?.(v)}
      placeholder={placeholder}
      allowClear={allowClear}
      style={{ minWidth: 140, ...style }}
      size={size}
      disabled={disabled}
      loading={loading}
      optionFilterProp="label"
      maxTagCount="responsive"
    />
  );
}

export function FgNumber(props: React.ComponentProps<typeof InputNumber>): ReactNode {
  return <InputNumber {...props} />;
}

/* ================= FgMoney (DS §7.1 — mọi số qua shared formatter) ================= */

function toMoney(v: Money | string | number | bigint | null | undefined): Money | null {
  if (v === null || v === undefined) return null;
  if (typeof v === 'object' && 'minor' in v) return money(v as { minor: unknown; currency?: string });
  return money(v as never);
}

/**
 * Hiển thị tiền ĐÚNG NGUYÊN TẮC: `—` khi thiếu (khác `0 ₫`), `−` U+2212 khi âm,
 * aria-label đọc được ("hai tỷ năm trăm... đồng" qua moneyAria đơn giản hoá).
 */
export function FgMoney({
  value,
  mode = 'full',
  signed,
  missingLabel = '—',
  style,
  className,
  emphasis,
  ariaLabel,
}: {
  value: Money | { minor: string; currency?: string; decimals?: number } | string | number | bigint | null | undefined;
  mode?: 'full' | 'compact' | 'kpi';
  signed?: boolean;
  missingLabel?: string;
  style?: CSSProperties;
  className?: string;
  /** chữ số làm nổi bật (KPI, header hồ sơ). */
  emphasis?: boolean;
  ariaLabel?: string;
}): ReactNode {
  const m = toMoney(value as never);
  const text = m === null ? missingLabel : formatMoney(m, { mode, signed });
  return (
    <span
      className={`fg-money ${emphasis ? 'fg-num' : ''} ${className ?? ''}`}
      style={{ ...style, fontWeight: emphasis ? 500 : undefined }}
      aria-label={ariaLabel ?? (m === null ? 'chưa có dữ liệu' : undefined)}
    >
      {text}
    </span>
  );
}

/**
 * Hiển thị tiền theo kiểu bảng Ngân hàng: bản ĐẦY ĐỦ ở trên + bản RÚT GỌN
 * (mờ, nhỏ) ở dưới — chỉ khi khác nhau. Dùng cho các ô/KPI từng hiển thị compact đơn lẻ.
 * "Gọn gàng" (ui.neat): bỏ hẳn dòng rút gọn, chỉ giữ bản đầy đủ.
 */
export function FgMoneyStack({
  value,
  missingLabel = '—',
  emphasis,
  className,
  style,
  strike,
}: {
  value: Money | { minor: string; currency?: string; decimals?: number } | string | number | bigint | null | undefined;
  missingLabel?: string;
  emphasis?: boolean;
  className?: string;
  style?: CSSProperties;
  /** Gạch ngang số tiền (vd khoản đã huỷ). `inline-flex` không thừa kế `text-decoration` của cha nên phải đặt ở từng dòng. */
  strike?: boolean;
}): ReactNode {
  const m = toMoney(value as never);
  const ui = useUi();
  // "Gọn gàng": chỉ giữ bản đầy đủ, bỏ dòng số tiền dạng ngắn bên dưới.
  const neat = !!ui?.neat;
  if (m === null) {
    return <FgMoney value={null} mode="full" missingLabel={missingLabel} emphasis={emphasis} className={className} style={style} />;
  }
  const full = formatMoney(m, { mode: 'full' });
  const compact = formatMoney(m, { mode: 'compact' });
  return (
    <span
      className={className}
      style={{ display: 'inline-flex', flexDirection: 'column', alignItems: 'flex-end', lineHeight: 1.35, ...style }}
    >
      <FgMoney value={m} mode="full" emphasis={emphasis} style={strike ? { textDecoration: 'line-through' } : undefined} />
      {!neat && compact !== full ? (
        <span style={{ textDecoration: strike ? 'line-through' : undefined, fontSize: 'var(--fg-font-caption-size)', lineHeight: 'var(--fg-font-caption-line)', color: 'var(--fg-text-muted)' }}>
          {compact}
        </span>
      ) : null}
    </span>
  );
}

/**
 * Ngày giờ trong ô bảng: ngày ở dòng 1, giờ ở dòng 2 (chỉ khi có giờ), căn phải.
 * `value` là ISO (`…T…`) hoặc `YYYY-MM-DD`; trống/không hợp lệ → `—`.
 * "Gọn gàng" (ui.neat): bỏ dòng giờ, chỉ còn ngày/tháng/năm.
 */
export function FgDateTime({ value, seconds = false }: { value: string | null | undefined; seconds?: boolean }): ReactNode {
  const ui = useUi();
  if (!value) return '—';
  const d = dayjs(value);
  if (!d.isValid()) return '—';
  const hasTime = value.includes('T') && !ui?.neat;
  return (
    <span className="fg-num" style={{ display: 'inline-flex', flexDirection: 'column', alignItems: 'flex-end', lineHeight: 1.35, whiteSpace: 'nowrap' }}>
      <span>{d.format('DD/MM/YYYY')}</span>
      {hasTime ? (
        <span style={{ fontSize: 'var(--fg-font-caption-size)', lineHeight: 'var(--fg-font-caption-line)', color: 'var(--fg-text-muted)' }}>
          {d.format(seconds ? 'HH:mm:ss' : 'HH:mm')}
        </span>
      ) : null}
    </span>
  );
}

/** Input số tiền: hiển thị theo vi-VN, parse qua `parseMoneyInput` (cấm Number()/parseFloat). */
export function FgMoneyInput({
  value,
  onChange,
  placeholder,
  ariaLabel,
  disabled,
  status,
}: {
  value?: Money | null;
  onChange?: (m: Money | null) => void;
  placeholder?: string;
  ariaLabel?: string;
  disabled?: boolean;
  status?: 'error' | undefined;
}): ReactNode {
  const external = value ? moneyInputValue(value) : '';
  const [text, setText] = useState(external);
  const editing = useRef(false);
  const ref = useRef<InputRef>(null);
  const caret = useRef<{ digits: number } | null>(null);

  // value đổi từ ngoài (reset form, prefill) → đồng bộ, trừ khi người dùng đang gõ dở
  useEffect(() => {
    if (!editing.current) setText(external);
  }, [external]);

  // giữ con trỏ theo số chữ số đã gõ khi nhóm nghìn làm chuỗi dài/ngắn đi
  useLayoutEffect(() => {
    const pending = caret.current;
    const node = ref.current?.input;
    if (!pending || !node) return;
    caret.current = null;
    const display = node.value;
    const start = display.startsWith('-') ? 1 : 0;
    let seen = 0;
    let pos = display.length;
    if (pending.digits > 0) {
      for (let i = start; i < display.length; i++) {
        const c = display.charCodeAt(i);
        if (c >= 48 && c <= 57 && ++seen === pending.digits) {
          pos = i + 1;
          break;
        }
      }
    } else {
      pos = start;
    }
    node.setSelectionRange(pos, pos);
  }, [text]);

  return (
    <Input
      ref={ref}
      inputMode="numeric"
      aria-label={ariaLabel ?? 'Số tiền'}
      placeholder={placeholder ?? '0 ₫ · hoặc 2,5 tỷ'}
      value={text}
      disabled={disabled}
      status={status}
      onFocus={() => {
        editing.current = true;
      }}
      onBlur={() => {
        editing.current = false;
        setText(external);
      }}
      onChange={(e) => {
        const raw = e.target.value;
        const before = raw.slice(0, e.target.selectionStart ?? raw.length).replace(/\D/g, '').length;
        const display = formatMoneyTyping(raw);
        caret.current = { digits: before };
        setText(display);
        const trimmed = display.trim();
        if (!trimmed) onChange?.(null);
        else {
          try {
            onChange?.(parseMoneyInput(trimmed));
          } catch {
            /* chưa hợp lệ — giữ text, chưa báo có giá trị */
          }
        }
      }}
    />
  );
}


/* ================= FgStatusChip (DS §7.3, registry là nguồn duy nhất) ================= */

export function FgStatusChip({
  status,
  waitingDays,
  overdue,
  withOwner,
  size = 'default',
}: {
  status: string;
  waitingDays?: number;
  overdue?: boolean;
  /** thêm "· chờ N ngày" vào nhãn pending. */
  withOwner?: boolean;
  size?: 'default' | 'small';
}): ReactNode {
  const key = isStatusKey(status) ? status : null;
  const def = key ? STATUS_REGISTRY[key] : null;
  const tone = key ? statusTone(status) : 'neutral';
  const t = toneStyle(tone);
  const label = def ? `${def.glyph} ${def.labelVi}` : status;
  return (
    <>
      <span
        className="fg-chip"
        style={{ ...t, padding: size === 'small' ? '0 6px' : undefined }}
        role="status"
        aria-label={
          def
            ? `Trạng thái: ${def.labelVi}${key && def.pending && waitingDays !== undefined ? `, đã chờ ${waitingDays} ngày` : ''}`
            : `Trạng thái: ${status}`
        }
      >
        {label}
        {withOwner && key && def?.pending && waitingDays !== undefined ? (
          <span style={{ fontWeight: 400, opacity: 0.85 }}>· chờ {waitingDays} ngày</span>
        ) : null}
      </span>
      {/* overdue là chip THÊM VÀO, không thay status gốc (DS §3.1) */}
      {overdue ? (
        <span className="fg-chip" style={{ ...toneStyle('danger'), marginInlineStart: 6 }} role="status" aria-label="Quá hạn">
          ! Quá hạn
        </span>
      ) : null}
    </>
  );
}

/** chip tone tự do (severity/maturity/alert) — vẫn registry-driven, không hex. */
export function FgToneChip({ tone, children }: { tone: string; children: ReactNode }) {
  return (
    <span className="fg-chip" style={toneStyle(tone)} role="status">
      {children}
    </span>
  );
}

/* ================= FgAlert (DS §7.8) ================= */

export function FgAlert({
  tone = 'info',
  title,
  description,
  action,
  closable,
  style,
}: {
  tone?: 'info' | 'success' | 'warning' | 'attention' | 'danger' | 'neutral';
  title?: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  closable?: boolean;
  style?: CSSProperties;
}): ReactNode {
  const type = tone === 'danger' ? 'error' : tone === 'attention' ? 'warning' : tone === 'warning' ? 'warning' : tone === 'success' ? 'success' : 'info';
  return (
    <Alert
      type={type}
      showIcon
      closable={closable}
      action={action}
      title={title}
      description={description}
      style={{ borderRadius: 'var(--fg-radius-md)', ...style }}
      banner={false}
    />
  );
}

/* ================= FgTooltip / FgBadge ================= */

export function FgTooltip({ title, children }: { title: ReactNode; children: ReactNode }) {
  return <Tooltip title={title}>{children}</Tooltip>;
}

export function FgDot({ tone }: { tone: string }) {
  const t = toneStyle(tone);
  return (
    <span
      style={{ width: 8, height: 8, borderRadius: 'var(--fg-radius-full)', background: t.color, display: 'inline-block', flex: 'none' }}
      aria-hidden
    />
  );
}
