// Reusable custom UI primitives: input (with optional suggestions), select, segmented control, switch, button.
// Built without native OS form popups so every dialog and panel shares one calm, modern desktop feel.

import { createIcon } from './icons.js';

export type IconName = Parameters<typeof createIcon>[0];

/** Position a floating popup directly under (or above) an anchor inside a fixed viewport. */
function positionPopup(
  popup: HTMLElement,
  anchor: HTMLElement,
  { minWidth = 0, maxHeight = 240 }: { minWidth?: number, maxHeight?: number } = {},
) {
  const rect = anchor.getBoundingClientRect?.();
  if (!rect) return;
  const vw = window.innerWidth || 1024;
  const vh = window.innerHeight || 768;
  const width = Math.max(rect.width || 0, minWidth || 0);
  const gap = 6;
  const spaceBelow = vh - rect.bottom - gap - 8;
  const spaceAbove = rect.top - gap - 8;
  const openAbove = spaceBelow < Math.min(maxHeight, 160) && spaceAbove > spaceBelow;
  const left = Math.max(8, Math.min(rect.left, vw - Math.max(width, 160) - 8));

  popup.style.minWidth = width ? `${width}px` : '';
  popup.style.maxHeight = `${Math.max(120, Math.min(maxHeight, openAbove ? spaceAbove : spaceBelow))}px`;
  popup.style.left = `${left}px`;
  if (openAbove) {
    popup.style.top = '';
    popup.style.bottom = `${Math.max(8, vh - rect.top + gap)}px`;
    popup.dataset.side = 'top';
  } else {
    popup.style.bottom = '';
    popup.style.top = `${Math.max(8, rect.bottom + gap)}px`;
    popup.dataset.side = 'bottom';
  }
}

/** Modern button primitive. */
export function createUiButton(
  opts: { label?: string, ownerDocument?: Document, variant?: 'custom' | 'primary' | 'secondary' | 'ghost' | 'danger' | 'icon', size?: 'sm' | 'md' | 'lg', type?: 'button' | 'submit' | 'reset', icon?: IconName, iconSize?: number, ariaLabel?: string, title?: string, className?: string, square?: boolean, onClick?: (event: MouseEvent) => void } = {},
): HTMLButtonElement {
  const {
    label = '',
    variant = 'secondary',
    size = 'md',
    type = 'button',
    icon,
    iconSize = size === 'sm' ? 14 : 15,
    ariaLabel,
    title,
    className = '',
    square = false,
    onClick,
  } = opts;

  const btn = (opts.ownerDocument ?? document).createElement('button');
  btn.type = type;
  // Tabs, menu items and other compound controls provide their own layout.
  const classes = variant === 'custom' ? [] : ['ui-btn', `ui-btn-${variant}`, `ui-btn-${size}`];
  if (square) classes.push('ui-btn-square');
  if (className) classes.push(className);
  btn.className = classes.join(' ');
  if (ariaLabel) btn.setAttribute('aria-label', ariaLabel);
  if (title) btn.title = title;
  if (icon) btn.appendChild(createIcon(icon, { size: iconSize, className: 'ui-btn-icon' }));
  if (label) {
    const text = (opts.ownerDocument ?? document).createElement('span');
    text.className = 'ui-btn-label';
    text.textContent = label;
    btn.appendChild(text);
  }
  if (onClick) btn.addEventListener('click', onClick);
  return btn;
}

export function createUiTextField(type: HTMLInputElement['type'] = 'text', className = '') {
  const input = document.createElement('input');
  input.type = type;
  input.className = className ? 'ui-input ' + className : 'ui-input';
  input.setAttribute('autocomplete', 'off');
  return input;
}

export function createUiTextarea(className = '', ownerDocument = document) {
  const area = ownerDocument.createElement('textarea');
  area.className = className ? 'ui-textarea ' + className : 'ui-textarea';
  return area;
}

// Shared element builder for panels that mix layout elements and controls.
export function createUiElement<K extends keyof HTMLElementTagNameMap>(
  tag: K, className = '', text?: string,
): HTMLElementTagNameMap[K] {
  const element = tag === 'button' ? createUiButton({ variant: 'custom', className })
    : tag === 'input' ? createUiTextField('text', className)
    : tag === 'textarea' ? createUiTextarea(className)
    : document.createElement(tag);
  if (className && tag !== 'button' && tag !== 'input' && tag !== 'textarea') element.className = className;
  if (text !== undefined) element.textContent = text;
  return element as HTMLElementTagNameMap[K];
}

/**
 * Modern text input with optional leading icon, monospace styling, clear button,
 * and a custom dropdown suggestions list (replaces native <datalist>).
 */
export function createUiInput(
  opts: { id?: string, value?: string, placeholder?: string, type?: 'text' | 'search' | 'url' | 'password' | 'number', mono?: boolean, icon?: IconName, clearable?: boolean, spellcheck?: boolean, autocomplete?: string, ariaLabel?: string, describedBy?: string, className?: string, getSuggestions?: () => Array<{ value: string, label?: string, description?: string }>, onInput?: (value: string) => void, onChange?: (value: string) => void } = {},
) {
  const wrap = document.createElement('div');
  wrap.className = ['ui-input-wrap', opts.mono ? 'is-mono' : '', opts.icon ? 'has-icon' : '', opts.className || '']
    .filter(Boolean).join(' ');

  if (opts.icon) {
    const iconEl = document.createElement('span');
    iconEl.className = 'ui-input-icon';
    iconEl.setAttribute('aria-hidden', 'true');
    iconEl.appendChild(createIcon(opts.icon, { size: 15 }));
    wrap.appendChild(iconEl);
  }

  const input = createUiTextField(opts.type);
  input.className = ['ui-input', opts.mono ? 'is-mono' : ''].filter(Boolean).join(' ');
  if (opts.id) input.id = opts.id;
  if (opts.value !== undefined) input.value = opts.value;
  if (opts.placeholder) input.placeholder = opts.placeholder;
  if (opts.spellcheck !== undefined) input.spellcheck = opts.spellcheck;
  input.setAttribute('autocomplete', opts.autocomplete || 'off');
  if (opts.ariaLabel) input.setAttribute('aria-label', opts.ariaLabel);
  if (opts.describedBy) input.setAttribute('aria-describedby', opts.describedBy);
  wrap.appendChild(input);

  let clearBtn: HTMLButtonElement | null = null;
  if (opts.clearable) {
    clearBtn = document.createElement('button');
    clearBtn.type = 'button';
    clearBtn.className = 'ui-input-clear';
    clearBtn.setAttribute('aria-label', 'Kosongkan');
    clearBtn.hidden = !input.value;
    clearBtn.appendChild(createIcon('x', { size: 13 }));
    clearBtn.addEventListener('mousedown', (event) => event.preventDefault());
    clearBtn.addEventListener('click', () => {
      input.value = '';
      syncClear();
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
      input.focus();
    });
    wrap.appendChild(clearBtn);
  }

  function syncClear() {
    if (clearBtn) clearBtn.hidden = !input.value;
  }

  let menu: HTMLElement | null = null;
  let menuOpen = false;
  let activeIndex = -1;
  let currentSuggestions: Array<{ value: string, label?: string, description?: string }> = [];
  let chevronBtn: HTMLButtonElement | null = null;

  function ensureMenu() {
    if (menu) return menu;
    menu = document.createElement('div');
    menu.className = 'ui-popover-list ui-suggest-list';
    menu.setAttribute('role', 'listbox');
    menu.hidden = true;
    wrap.appendChild(menu);
    return menu;
  }

  function closeSuggestions() {
    if (!menuOpen || !menu) return;
    menuOpen = false;
    activeIndex = -1;
    menu.hidden = true;
    wrap.classList.remove('is-open');
    input.setAttribute('aria-expanded', 'false');
    document.removeEventListener('pointerdown', onOutsidePointer, true);
  }

  function onOutsidePointer(event: Event) {
    const target = event.target as Node | null;
    if (target && wrap.contains(target)) return;
    closeSuggestions();
  }

  function renderSuggestions(filterText: string) {
    if (!opts.getSuggestions) return;
    const all = opts.getSuggestions() || [];
    const query = (filterText || '').trim().toLowerCase();
    currentSuggestions = query
      ? all.filter((s) => s.value.toLowerCase().includes(query) || (s.label || '').toLowerCase().includes(query))
      : all;

    const listEl = ensureMenu();
    if (!currentSuggestions.length) {
      closeSuggestions();
      return;
    }
    const frag = document.createDocumentFragment();
    currentSuggestions.forEach((item, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ui-option';
      if (idx === activeIndex) btn.classList.add('is-active');
      if (item.value === input.value) btn.classList.add('is-selected');
      btn.setAttribute('role', 'option');
      btn.setAttribute('aria-selected', String(item.value === input.value));

      const textWrap = document.createElement('span');
      textWrap.className = 'ui-option-text';
      const title = document.createElement('span');
      title.className = 'ui-option-label';
      title.textContent = item.label || item.value;
      textWrap.appendChild(title);
      if (item.label && item.label !== item.value) {
        const sub = document.createElement('span');
        sub.className = 'ui-option-desc ui-mono';
        sub.textContent = item.value;
        textWrap.appendChild(sub);
      } else if (item.description) {
        const sub = document.createElement('span');
        sub.className = 'ui-option-desc';
        sub.textContent = item.description;
        textWrap.appendChild(sub);
      }
      btn.appendChild(textWrap);
      if (item.value === input.value) {
        btn.appendChild(createIcon('check', { size: 14, className: 'ui-option-check' }));
      }
      btn.addEventListener('mousedown', (event) => event.preventDefault());
      btn.addEventListener('click', () => {
        input.value = item.value;
        syncClear();
        closeSuggestions();
        opts.onInput?.(item.value);
        opts.onChange?.(item.value);
        input.dispatchEvent(new Event('change', { bubbles: true }));
      });
      frag.appendChild(btn);
    });
    listEl.replaceChildren(frag);
    listEl.hidden = false;
    menuOpen = true;
    wrap.classList.add('is-open');
    input.setAttribute('aria-expanded', 'true');
    positionPopup(listEl, wrap, { maxHeight: 220 });
    document.addEventListener('pointerdown', onOutsidePointer, true);
  }

  if (opts.getSuggestions) {
    wrap.classList.add('has-suggest');
    input.setAttribute('role', 'combobox');
    input.setAttribute('aria-autocomplete', 'list');
    input.setAttribute('aria-expanded', 'false');

    chevronBtn = document.createElement('button');
    chevronBtn.type = 'button';
    chevronBtn.className = 'ui-input-chevron';
    chevronBtn.tabIndex = -1;
    chevronBtn.setAttribute('aria-label', 'Tampilkan saran');
    chevronBtn.appendChild(createIcon('chevron-down', { size: 14 }));
    chevronBtn.addEventListener('mousedown', (event) => event.preventDefault());
    chevronBtn.addEventListener('click', () => {
      if (menuOpen) closeSuggestions();
      else {
        input.focus();
        renderSuggestions('');
      }
    });
    wrap.appendChild(chevronBtn);

    input.addEventListener('focus', () => {
      if (!menuOpen) renderSuggestions('');
    });
    input.addEventListener('keydown', (event) => {
      if (event.key === 'ArrowDown') {
        if (!menuOpen) {
          renderSuggestions(input.value);
          return;
        }
        event.preventDefault();
        activeIndex = Math.min(activeIndex + 1, currentSuggestions.length - 1);
        renderSuggestions(input.value);
      } else if (event.key === 'ArrowUp' && menuOpen) {
        event.preventDefault();
        activeIndex = Math.max(activeIndex - 1, 0);
        renderSuggestions(input.value);
      } else if (event.key === 'Enter' && menuOpen && activeIndex >= 0 && currentSuggestions[activeIndex]) {
        event.preventDefault();
        const picked = currentSuggestions[activeIndex].value;
        input.value = picked;
        syncClear();
        closeSuggestions();
        opts.onInput?.(picked);
        opts.onChange?.(picked);
        input.dispatchEvent(new Event('change', { bubbles: true }));
      } else if (event.key === 'Escape' && menuOpen) {
        event.preventDefault();
        event.stopPropagation();
        closeSuggestions();
      }
    });
  }

  input.addEventListener('input', () => {
    syncClear();
    activeIndex = -1;
    if (opts.getSuggestions) renderSuggestions(input.value);
    opts.onInput?.(input.value);
  });
  input.addEventListener('change', () => {
    syncClear();
    opts.onChange?.(input.value);
  });
  input.addEventListener('blur', () => {
    if (menuOpen) queueMicrotask(() => {
      if (!wrap.contains(document.activeElement)) closeSuggestions();
    });
  });

  return {
    el: wrap,
    input,
    get value() { return input.value; },
    set value(v) { input.value = v; syncClear(); },
    get disabled() { return input.disabled; },
    set disabled(d) {
      input.disabled = Boolean(d);
      wrap.classList.toggle('is-disabled', Boolean(d));
      if (clearBtn) clearBtn.disabled = Boolean(d);
      if (chevronBtn) chevronBtn.disabled = Boolean(d);
    },
    focus: () => input.focus(),
    close: closeSuggestions,
  };
}

export type UiSelectOption = { disabled?: boolean, value: string, label: string, description?: string, icon?: IconName, badge?: string };

/**
 * Custom accessible Select / Dropdown (replaces native OS <select>).
 * Keeps `id` on the focusable trigger button so <label htmlFor> and focus tests stay intact.
 */
export function createUiSelect(
  opts: { id?: string, options: UiSelectOption[], value?: string, placeholder?: string, ariaLabel?: string, describedBy?: string, className?: string, onChange?: (value: string) => void },
) {
  const wrap = document.createElement('div');
  wrap.className = ['ui-select-wrap', opts.className || ''].filter(Boolean).join(' ');

  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'ui-select-trigger';
  if (opts.id) trigger.id = opts.id;
  trigger.setAttribute('role', 'combobox');
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-expanded', 'false');
  if (opts.ariaLabel) trigger.setAttribute('aria-label', opts.ariaLabel);
  if (opts.describedBy) trigger.setAttribute('aria-describedby', opts.describedBy);

  const valueSlot = document.createElement('span');
  valueSlot.className = 'ui-select-value';
  const chevron = createIcon('chevron-down', { size: 15, className: 'ui-select-chevron' });
  trigger.append(valueSlot, chevron);

  const menu = document.createElement('div');
  menu.className = 'ui-popover-list ui-select-list';
  menu.setAttribute('role', 'listbox');
  menu.hidden = true;

  wrap.append(trigger, menu);

  let options: UiSelectOption[] = [...(opts.options || [])];
  let selectedValue = opts.value ?? options[0]?.value ?? '';
  let isOpen = false;
  let activeIndex = -1;

  function selectedOption() {
    return options.find((opt) => opt.value === selectedValue) || null;
  }

  function syncTrigger() {
    const current = selectedOption();
    valueSlot.replaceChildren();
    if (current?.icon) {
      valueSlot.appendChild(createIcon(current.icon, { size: 14, className: 'ui-select-value-icon' }));
    }
    const label = document.createElement('span');
    label.className = 'ui-select-value-text';
    if (current) {
      label.textContent = current.label;
      valueSlot.classList.remove('is-placeholder');
    } else {
      label.textContent = opts.placeholder || 'Pilih…';
      valueSlot.classList.add('is-placeholder');
    }
    valueSlot.appendChild(label);
  }

  function renderOptions() {
    const frag = document.createDocumentFragment();
    options.forEach((opt, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      const isSelected = opt.value === selectedValue;
      btn.className = ['ui-option', isSelected ? 'is-selected' : '', idx === activeIndex ? 'is-active' : '']
        .filter(Boolean).join(' ');
      btn.setAttribute('role', 'option');
      btn.setAttribute('aria-selected', String(isSelected));
      btn.dataset.value = opt.value;
      btn.disabled = Boolean(opt.disabled);

      if (opt.icon) {
        btn.appendChild(createIcon(opt.icon, { size: 15, className: 'ui-option-icon' }));
      }

      const textWrap = document.createElement('span');
      textWrap.className = 'ui-option-text';
      const labelEl = document.createElement('span');
      labelEl.className = 'ui-option-label';
      labelEl.textContent = opt.label;
      textWrap.appendChild(labelEl);
      if (opt.description) {
        const descEl = document.createElement('span');
        descEl.className = 'ui-option-desc';
        descEl.textContent = opt.description;
        textWrap.appendChild(descEl);
      }
      btn.appendChild(textWrap);

      if (opt.badge) {
        const badgeEl = document.createElement('span');
        badgeEl.className = 'ui-option-badge';
        badgeEl.textContent = opt.badge;
        btn.appendChild(badgeEl);
      }

      if (isSelected) {
        btn.appendChild(createIcon('check', { size: 14, className: 'ui-option-check' }));
      }

      btn.addEventListener('click', (event) => {
        event.stopPropagation();
        selectValue(opt.value, true);
        close(true);
      });
      frag.appendChild(btn);
    });
    menu.replaceChildren(frag);
  }

  function close(restoreFocus = false) {
    if (!isOpen) return;
    isOpen = false;
    menu.hidden = true;
    wrap.classList.remove('is-open');
    trigger.setAttribute('aria-expanded', 'false');
    document.removeEventListener('pointerdown', onOutsidePointer, true);
    window.removeEventListener('resize', onWindowChange);
    if (restoreFocus && trigger.isConnected) trigger.focus();
  }

  function open() {
    if (trigger.disabled || isOpen) return;
    isOpen = true;
    activeIndex = Math.max(0, options.findIndex((o) => o.value === selectedValue));
    renderOptions();
    menu.hidden = false;
    wrap.classList.add('is-open');
    trigger.setAttribute('aria-expanded', 'true');
    positionPopup(menu, trigger, { maxHeight: 260 });
    document.addEventListener('pointerdown', onOutsidePointer, true);
    window.addEventListener('resize', onWindowChange);
  }

  function onOutsidePointer(event: Event) {
    const target = event.target as Node | null;
    if (target && wrap.contains(target)) return;
    close(false);
  }

  function onWindowChange() {
    close(false);
  }

  function selectValue(nextValue: string, notify: boolean) {
    if (options.find(option => option.value === nextValue)?.disabled) return;
    const changed = nextValue !== selectedValue;
    selectedValue = nextValue;
    syncTrigger();
    if (notify && changed) {
      opts.onChange?.(selectedValue);
      trigger.dispatchEvent(new Event('change', { bubbles: true }));
    }
  }

  function moveActive(delta: number) {
    if (!options.length) return;
    for (let step = 0; step < options.length; step += 1) {
      activeIndex = (activeIndex + delta + options.length) % options.length;
      if (!options[activeIndex].disabled) break;
    }
    renderOptions();
    const activeBtn = menu.querySelectorAll('.ui-option')[activeIndex];
    activeBtn?.scrollIntoView?.({ block: 'nearest' });
  }

  trigger.addEventListener('click', () => {
    if (isOpen) close(false);
    else open();
  });

  trigger.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (!isOpen) open();
      else moveActive(1);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (!isOpen) open();
      else moveActive(-1);
    } else if (event.key === 'Enter' || event.key === ' ') {
      if (isOpen) {
        event.preventDefault();
        const picked = options[activeIndex];
        if (picked) selectValue(picked.value, true);
        close(true);
      }
    } else if (event.key === 'Escape' && isOpen) {
      event.preventDefault();
      event.stopPropagation();
      close(true);
    } else if (event.key === 'Tab' && isOpen) {
      close(false);
    }
  });

  syncTrigger();

  return {
    el: wrap,
    trigger,
    get value() { return selectedValue; },
    set value(v) {
      selectedValue = v;
      syncTrigger();
      if (isOpen) renderOptions();
    },
    get disabled() { return trigger.disabled; },
    set disabled(d) {
      trigger.disabled = Boolean(d);
      wrap.classList.toggle('is-disabled', Boolean(d));
      if (d) close(false);
    },
    setOptions(nextOptions: typeof options) {
      options = [...nextOptions];
      syncTrigger();
      if (isOpen) renderOptions();
    },
    focus: () => trigger.focus(),
    close: () => close(false),
  };
}

/** Modern segmented control (pill track with crisp raised active item). */
export function createUiSegmented(
  opts: { items: Array<{ value: string, label: string, icon?: IconName, dataset?: Record<string, string> }>, value?: string, labelledBy?: string, ariaLabel?: string, className?: string, itemClassName?: string, onChange?: (value: string) => void },
) {
  const group = document.createElement('div');
  group.className = ['ui-segmented', opts.className || ''].filter(Boolean).join(' ');
  group.setAttribute('role', 'group');
  if (opts.labelledBy) group.setAttribute('aria-labelledby', opts.labelledBy);
  if (opts.ariaLabel) group.setAttribute('aria-label', opts.ariaLabel);

  let current = opts.value ?? opts.items[0]?.value ?? '';

  const buttonMap: Map<string, { btn: HTMLButtonElement, labelEl: HTMLElement }> = new Map();

  for (const item of opts.items) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = ['ui-segmented-btn', opts.itemClassName || ''].filter(Boolean).join(' ');
    btn.dataset.value = item.value;
    if (item.dataset) {
      for (const [key, val] of Object.entries(item.dataset)) {
        btn.dataset[key] = val;
      }
    }
    if (item.icon) btn.appendChild(createIcon(item.icon, { size: 14, className: 'ui-segmented-icon' }));
    const labelEl = document.createElement('span');
    labelEl.textContent = item.label;
    btn.appendChild(labelEl);
    btn.addEventListener('click', () => {
      current = item.value;
      sync();
      opts.onChange?.(current);
    });
    buttonMap.set(item.value, { btn, labelEl });
    group.appendChild(btn);
  }

  function sync() {
    for (const [val, entry] of buttonMap) {
      const active = val === current;
      entry.btn.setAttribute('aria-pressed', String(active));
      entry.btn.classList.toggle('is-active', active);
    }
  }
  sync();

  return {
    el: group,
    get value() { return current; },
    set value(v) { current = v; sync(); },
    setItemLabel(val: string, text: string) {
      const entry = buttonMap.get(val);
      if (entry) entry.labelEl.textContent = text;
    },
    getButtons: () => [...buttonMap.values()].map((e) => e.btn),
  };
}

/** Modern accessible toggle switch (replaces native checkbox for settings toggles). */
export function createUiSwitch(
  opts: { id?: string, checked?: boolean, disabled?: boolean, label?: string, ariaLabel?: string, onChange?: (checked: boolean) => void } = {},
) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'ui-switch';
  if (opts.id) btn.id = opts.id;
  btn.setAttribute('role', 'switch');
  if (opts.ariaLabel || opts.label) btn.setAttribute('aria-label', opts.ariaLabel || opts.label || '');

  const thumb = document.createElement('span');
  thumb.className = 'ui-switch-thumb';
  thumb.setAttribute('aria-hidden', 'true');
  btn.appendChild(thumb);

  let checked = Boolean(opts.checked);
  let disabled = Boolean(opts.disabled);

  function sync() {
    btn.setAttribute('aria-checked', String(checked));
    btn.classList.toggle('is-checked', checked);
    btn.disabled = disabled;
  }

  btn.addEventListener('click', () => {
    if (disabled) return;
    checked = !checked;
    sync();
    opts.onChange?.(checked);
    btn.dispatchEvent(new Event('change', { bubbles: true }));
  });

  sync();

  return {
    el: btn,
    get checked() { return checked; },
    set checked(v) { checked = Boolean(v); sync(); },
    get disabled() { return disabled; },
    set disabled(d) { disabled = Boolean(d); sync(); },
    focus: () => btn.focus(),
  };
}
