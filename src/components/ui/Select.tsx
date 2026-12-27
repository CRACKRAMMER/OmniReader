import {
    useCallback,
    useEffect,
    useId,
    useLayoutEffect,
    useRef,
    useState,
    type KeyboardEvent,
} from 'react';
import { createPortal } from 'react-dom';
import { useSelection } from '@crackrammer/prism-design-react';
import { useI18n } from '../../i18n/index.ts';
import { registerSelectDismiss } from './selectBack.ts';
import { IconCheck, IconChevronDown, IconClose } from './Icons.tsx';

export interface SelectOption<T extends string = string> {
    value: T;
    label: string;
    description?: string;
    disabled?: boolean;
}

export function Select<T extends string = string>({
    value,
    options,
    onChange,
    ariaLabel,
    placeholder = '—',
    disabled = false,
    size = 'md',
    className = '',
    testId,
}: {
    value: T;
    options: Array<SelectOption<T>>;
    onChange: (value: T) => void;
    ariaLabel?: string;
    placeholder?: string;
    disabled?: boolean;
    size?: 'sm' | 'md';
    className?: string;
    testId?: string;
}) {
    const listboxId = useId();
    const triggerRef = useRef<HTMLButtonElement | null>(null);
    const panelRef = useRef<HTMLDivElement | null>(null);
    const [open, setOpen] = useState(false);
    const { t } = useI18n();
    const { active, activate, navigate } = useSelection({ options, value: [value] });
    const activeIdx = options.findIndex(option => option === active);
    const activeId = activeIdx < 0 ? undefined : `${listboxId}-option-${activeIdx}`;
    const [coords, setCoords] = useState<{
        left: number;
        top: number;
        width: number;
        maxHeight: number;
        bottomSheet: boolean;
    }>({
        left: 0,
        top: 0,
        width: 180,
        maxHeight: 280,
        bottomSheet: false,
    });

    const selectedOption = options.find(option => option.value === value);

    const updatePosition = useCallback(
        (closeIfOffscreen = false) => {
            const trigger = triggerRef.current;
            if (!trigger || typeof window === 'undefined') return;
            const rect = trigger.getBoundingClientRect();
            const vw = window.innerWidth;
            const vh = window.innerHeight;
            const useSheet = vw < 640 && options.length > 5;
            if (useSheet) {
                setCoords({
                    left: 0,
                    top: 0,
                    width: vw,
                    maxHeight: Math.round(vh * 0.62),
                    bottomSheet: true,
                });
                return;
            }
            if (
                closeIfOffscreen &&
                (rect.bottom < 0 || rect.top > vh || rect.right < 0 || rect.left > vw)
            ) {
                setOpen(false);
                return;
            }
            const estimatedHeight = Math.min(280, options.length * 44 + 16);
            const spaceBelow = vh - rect.bottom - 12;
            const spaceAbove = rect.top - 12;
            const placeAbove = spaceBelow < estimatedHeight && spaceAbove > spaceBelow;
            const maxHeight = Math.max(
                40,
                Math.min(280, placeAbove ? spaceAbove - 6 : spaceBelow - 6),
            );
            const desiredWidth = Math.min(vw - 16, Math.max(rect.width, 168));
            const left = Math.max(8, Math.min(vw - desiredWidth - 8, rect.left));
            const top = placeAbove
                ? Math.max(8, rect.top - Math.min(estimatedHeight, maxHeight) - 6)
                : Math.min(vh - 60, rect.bottom + 6);
            setCoords({
                left,
                top,
                width: desiredWidth,
                maxHeight,
                bottomSheet: false,
            });
        },
        [options.length],
    );

    const dismiss = useCallback((restoreFocus = true) => {
        setOpen(false);
        if (restoreFocus) triggerRef.current?.focus({ preventScroll: true });
    }, []);

    if (open && (disabled || !options.length)) setOpen(false);

    useLayoutEffect(() => {
        if (open) return registerSelectDismiss(dismiss);
    }, [open, dismiss]);

    // Re-evaluate after switching between a bottom sheet and a narrower dropdown.
    useLayoutEffect(() => {
        const panel = panelRef.current;
        if (!open || !panel || !activeId) return;
        const item = document.getElementById(activeId);
        if (!item || !panel.contains(item)) return;
        const list = item.parentElement!;
        const bounds = list.getBoundingClientRect();
        const rect = item.getBoundingClientRect();
        if (rect.top < bounds.top) list.scrollTop -= bounds.top - rect.top;
        else if (rect.bottom > bounds.bottom) list.scrollTop += rect.bottom - bounds.bottom;
    }, [open, activeId, coords]);

    useEffect(() => {
        if (!open) return;
        const onResize = () => updatePosition(false);
        const onScroll = (e: Event) => {
            if (e.target instanceof Node && panelRef.current?.contains(e.target)) return;
            updatePosition(true);
        };
        const onGlobalKey = (e: globalThis.KeyboardEvent) => {
            if (e.key === 'Tab') {
                dismiss(false);
            } else if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                dismiss();
            }
        };
        window.addEventListener('resize', onResize);
        window.addEventListener('scroll', onScroll, true);
        window.addEventListener('keydown', onGlobalKey, true);
        return () => {
            window.removeEventListener('resize', onResize);
            window.removeEventListener('scroll', onScroll, true);
            window.removeEventListener('keydown', onGlobalKey, true);
        };
    }, [open, updatePosition, dismiss]);

    const openMenu = () => {
        if (disabled || options.length === 0) return;
        updatePosition();
        activate(undefined);
        setOpen(true);
    };

    const commitOption = (opt: SelectOption<T>) => {
        if (opt.disabled) return;
        onChange(opt.value);
        dismiss();
    };

    const handleTriggerKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
        if (disabled || e.nativeEvent.isComposing || e.keyCode === 229) return;
        if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            if (e.repeat) return;
            if (!open) openMenu();
            else if (activeIdx >= 0) commitOption(options[activeIdx]);
        } else if (open) {
            navigate(e);
        } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            openMenu();
        }
    };

    const sizeClass =
        size === 'sm'
            ? 'min-h-8 px-2.5 py-1 text-xs'
            : 'min-h-9 px-3 py-1.5 text-sm';

    return (
        <>
            <button
                ref={triggerRef}
                type="button"
                role="combobox"
                disabled={disabled}
                aria-label={ariaLabel}
                aria-haspopup="listbox"
                aria-expanded={open}
                aria-controls={open ? listboxId : undefined}
                aria-activedescendant={open ? activeId : undefined}
                data-testid={testId}
                data-select-value={value}
                onClick={() => (open ? setOpen(false) : openMenu())}
                onKeyDown={handleTriggerKeyDown}
                className={`inline-flex items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-primary)] font-medium transition-colors max-w-full min-w-0 cursor-pointer hover:border-[var(--border-strong)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] disabled:opacity-45 disabled:cursor-not-allowed ${sizeClass} ${className}`}
            >
                <span className="truncate min-w-0 flex-1 text-left">
                    {selectedOption?.label ?? placeholder}
                </span>
                <IconChevronDown
                    size={size === 'sm' ? 13 : 15}
                    className={`shrink-0 text-[var(--text-muted)] transition-transform duration-150 ${
                        open ? 'rotate-180 text-[var(--accent)]' : ''
                    }`}
                />
            </button>

            {open && typeof document !== 'undefined'
                ? createPortal(
                      <div
                          className={`fixed inset-0 z-[80] ${coords.bottomSheet ? 'flex items-end bg-[var(--bg-overlay)] backdrop-blur-[1px]' : ''}`}
                          onClick={e => {
                              if (e.target === e.currentTarget) {
                                  e.stopPropagation();
                                  dismiss();
                              }
                          }}
                      >
                          {coords.bottomSheet ? (
                              <div
                                  ref={panelRef}
                                  role="dialog"
                                  aria-modal="true"
                                  data-select-sheet="true"
                                  aria-label={ariaLabel || placeholder}
                                  className="w-full rounded-t-2xl bg-[var(--bg-surface)] border-t border-[var(--border-subtle)] shadow-[var(--shadow-float)] pb-[calc(0.75rem+var(--overlay-safe-bottom))] overflow-hidden"
                              >
                                  <div className="flex items-center justify-between px-4 py-3 border-b border-[var(--border-subtle)]">
                                      <span className="text-xs font-semibold text-[var(--text-primary)] truncate">
                                          {ariaLabel || placeholder}
                                      </span>
                                      <button
                                          type="button"
                                          onClick={() => dismiss()}
                                          aria-label={t('common.close')}
                                          className="p-2 -mr-1 rounded-lg text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] cursor-pointer"
                                      >
                                          <IconClose size={15} />
                                      </button>
                                  </div>
                                  <div
                                      id={listboxId}
                                      role="listbox"
                                      aria-label={ariaLabel}
                                      data-testid={testId ? `${testId}-listbox` : undefined}
                                      className="overflow-y-auto p-2 flex flex-col gap-0.5"
                                      style={{ maxHeight: coords.maxHeight }}
                                  >
                                      {options.map((opt, idx) => {
                                          const selected = opt.value === value;
                                          const isActive = idx === activeIdx;
                                          return (
                                              <button
                                                  key={opt.value}
                                                  type="button"
                                                  role="option"
                                                  tabIndex={-1}
                                                  id={`${listboxId}-option-${idx}`}
                                                  aria-selected={selected}
                                                  disabled={opt.disabled}
                                                  data-option-value={opt.value}
                                                  onClick={() => commitOption(opt)}
                                                  onMouseMove={() => !opt.disabled && activate(opt.value)}
                                                  className={`w-full shrink-0 flex items-center justify-between gap-2.5 px-3 py-2.5 rounded-xl text-left text-sm transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${isActive ? 'ring-1 ring-inset ring-[var(--accent)]' : ''} ${
                                                      selected
                                                          ? 'bg-[var(--accent-soft)] text-[var(--accent)] font-semibold'
                                                          : isActive
                                                            ? 'bg-[var(--bg-elevated)] text-[var(--text-primary)]'
                                                            : 'text-[var(--text-primary)] hover:bg-[var(--bg-elevated)]'
                                                  }`}
                                              >
                                                  <div className="min-w-0 flex-1">
                                                      <div className="truncate">{opt.label}</div>
                                                      {opt.description ? (
                                                          <div className="text-[11px] text-[var(--text-muted)] truncate mt-0.5">
                                                              {opt.description}
                                                          </div>
                                                      ) : null}
                                                  </div>
                                                  {selected ? (
                                                      <IconCheck size={15} className="shrink-0" />
                                                  ) : null}
                                              </button>
                                          );
                                      })}
                                  </div>
                              </div>
                          ) : (
                              <div
                                  ref={panelRef}
                                  id={listboxId}
                                  role="listbox"
                                  aria-label={ariaLabel}
                                  data-testid={testId ? `${testId}-listbox` : undefined}
                                  style={{
                                      position: 'fixed',
                                      left: coords.left,
                                      top: coords.top,
                                      width: coords.width,
                                      maxHeight: coords.maxHeight,
                                  }}
                                  className="z-[80] overflow-y-auto rounded-xl bg-[var(--bg-surface)] border border-[var(--border-strong)] p-1.5 shadow-[var(--shadow-float)] flex flex-col gap-0.5"
                              >
                                  {options.map((opt, idx) => {
                                      const selected = opt.value === value;
                                      const isActive = idx === activeIdx;
                                      return (
                                          <button
                                              key={opt.value}
                                              type="button"
                                              role="option"
                                              tabIndex={-1}
                                              id={`${listboxId}-option-${idx}`}
                                              aria-selected={selected}
                                              disabled={opt.disabled}
                                              data-option-value={opt.value}
                                              onClick={() => commitOption(opt)}
                                              onMouseMove={() => !opt.disabled && activate(opt.value)}
                                              className={`w-full shrink-0 flex items-center justify-between gap-2 px-2.5 py-2 rounded-lg text-left text-xs sm:text-sm transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
                                                  selected
                                                      ? 'bg-[var(--accent-soft)] text-[var(--accent)] font-semibold'
                                                      : isActive
                                                        ? 'bg-[var(--bg-elevated)] text-[var(--text-primary)]'
                                                        : 'text-[var(--text-primary)] hover:bg-[var(--bg-elevated)]'
                                              }`}
                                          >
                                              <div className="min-w-0 flex-1">
                                                  <div className="truncate">{opt.label}</div>
                                                  {opt.description ? (
                                                      <div className="text-[11px] text-[var(--text-muted)] truncate mt-0.5">
                                                          {opt.description}
                                                      </div>
                                                  ) : null}
                                              </div>
                                              {selected ? (
                                                  <IconCheck size={14} className="shrink-0" />
                                              ) : null}
                                          </button>
                                      );
                                  })}
                              </div>
                          )}
                      </div>,
                      document.body,
                  )
                : null}
        </>
    );
}
