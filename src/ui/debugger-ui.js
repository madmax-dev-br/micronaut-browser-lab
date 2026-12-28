// Collapsible Debugger UI sidebar beside the Code Browser reader (.cb-body.has-debugger).
// Modeled closely on apk-browser-lab's src/debugger-ui.js with:
//   - Toolbar: Attach/Detach, Pause, Resume (F8), Step Over (F10), Step Into (F11), Step Out (Shift+F11), Run to Line, Force Early Return
//   - Paused status bar (location + reason + engine badge) & Snapshot fallback notice
//   - Exception details, Call Stack, Variables/Locals (expandable object handles + inline double-click edit), Watch (localStorage),
//     Threads, Breakpoints (enable/disable, jump, hit count, tags, remove, + Exception breakpoint, + Field watchpoint)
//   - Gutter markers (breakpoint, disabled, current), Shift+click condition/hit-count/logpoint popover, F9 toggle
//   - Page-level "Paused in debugger" callback for preview bar chip, workbench banner, and Code dock badge.
// Zero external dependencies; DOM-only via `root`; browser-safe.

import { ownerOfMethodKey, simpleName, toDescriptor, toDotted } from './code-browser.js';

const WATCH_KEY = 'mlab.debugger.watch.v1';
const PRIMITIVES = new Set(['int', 'long', 'short', 'byte', 'char', 'boolean', 'float', 'double']);

export function pauseReasonText(p) {
  if (!p) return '';
  if (p.reason === 'exception') return `exception ${simpleName(p.exception?.type || 'Throwable')}`;
  if (p.reason === 'step') return 'step';
  if (p.reason === 'pause') return 'paused';
  if (p.reason === 'run-to') return 'run to line';
  if (p.conditionError) return 'condition failed';
  return 'breakpoint';
}

export function pausedInfo(p, engine = null) {
  if (!p) return null;
  const cls = simpleName(p.location?.className || ownerOfMethodKey(p.location?.method) || '?');
  const method = p.location?.methodName || '?';
  const linePart = p.location?.line ? `:${p.location.line}` : (p.location?.pc !== undefined ? ` @pc ${p.location.pc}` : '');
  return {
    where: `${cls}.${method}${linePart}`,
    thread: p.threadName ?? p.thread ?? 'main',
    mode: p.mode || (engine === 'local-java' ? 'jdwp' : 'in-place'),
    reason: pauseReasonText(p),
    engine,
    location: p.location || null,
  };
}

export function valueText(value, type = null) {
  if (value === null || value === undefined) return { text: 'null', kind: 'null', handle: null };
  if (typeof value === 'string') {
    if (type === 'char') return { text: `'${value}'`, kind: 'string', handle: null };
    if (type && PRIMITIVES.has(type)) return { text: value, kind: 'number', handle: null };
    return { text: JSON.stringify(value.length > 200 ? value.slice(0, 200) + '…' : value), kind: 'string', handle: null };
  }
  if (typeof value === 'number' || typeof value === 'bigint') return { text: String(value), kind: 'number', handle: null };
  if (typeof value === 'boolean') return { text: String(value), kind: 'boolean', handle: null };
  if (typeof value === 'object') {
    if (value.$kind === 'list' || value.$kind === 'set' || value.$kind === 'collection') {
      return { text: `${simpleName(value.$type ?? value.$kind)} (size ${value.size ?? '?'})`, kind: 'object', handle: value.$handle ?? null };
    }
    if (value.$kind === 'map') {
      return { text: `${simpleName(value.$type ?? 'Map')} (size ${value.size ?? '?'})`, kind: 'object', handle: value.$handle ?? null };
    }
    if (value.$kind === 'array' || Array.isArray(value.elements) || Array.isArray(value.items)) {
      return { text: `${value.$type ?? 'array'}[${value.length ?? value.size ?? '?'}]`, kind: 'object', handle: value.$handle ?? null };
    }
    if (value.$type) {
      return {
        text: `${simpleName(value.$type)}${value.$handle ? ` (#${String(value.$handle).split('.')[0]})` : ''}`.trim(),
        kind: 'object',
        handle: value.$handle ?? null,
      };
    }
    try { return { text: JSON.stringify(value).slice(0, 200), kind: 'object', handle: null }; }
    catch { return { text: String(value), kind: 'object', handle: null }; }
  }
  return { text: String(value), kind: 'other', handle: null };
}

export function createDebuggerUi({
  root,
  api,
  controller,
  page = null,
  isVisible = () => !root.hidden,
  onEnsureVisible = () => {},
  storage = (() => { try { return globalThis.localStorage ?? null; } catch { return null; } })(),
  doc = globalThis.document,
}) {
  const h = (tag, props = {}, ...children) => {
    const el = doc.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? '' : String(v));
    }
    for (const child of children.flat()) {
      if (child !== null && child !== undefined && child !== false) el.append(child);
    }
    return el;
  };

  const U = {
    frames: null,
    frame: 0,
    activeThread: null,
    locals: null,
    threads: [],
    expanded: new Map(),
    watch: loadWatch(),
    watchValues: new Map(),
    seq: 0,
    popover: null,
    note: '',
    lastPausedSeq: null,
    openKey: null,
    dirty: false,
    showReturnForm: false,
  };

  function loadWatch() {
    try {
      const list = JSON.parse(storage?.getItem?.(WATCH_KEY) ?? '[]');
      return Array.isArray(list) ? list.filter((x) => typeof x === 'string').slice(0, 30) : [];
    } catch {
      return [];
    }
  }

  function saveWatch() {
    try { storage?.setItem?.(WATCH_KEY, JSON.stringify(U.watch)); } catch { /* ignore */ }
  }

  // ---- Markup ----
  const button = (cls, label, title, onclick, word = false) => h('button', {
    type: 'button',
    class: `dbg-tool ${cls}`,
    title,
    'aria-label': title,
    onclick,
  }, h('span', { class: word ? 'dbg-word' : 'dbg-glyph', 'aria-hidden': 'true', text: label }));

  const tools = {
    attach: button('dbg-attach', 'Attach', 'Attach the debugger (clicking a gutter line also attaches)', () => act(() => controller.attach()), true),
    pause: button('dbg-pause', '❚❚', 'Pause execution', () => act(() => controller.command('pause'))),
    resume: button('dbg-resume', '▶', 'Resume (F8)', () => act(resume)),
    over: button('dbg-over', '↷', 'Step over (F10)', () => act(() => step('over'))),
    into: button('dbg-into', '↓', 'Step into (F11)', () => act(() => step('into'))),
    out: button('dbg-out', '↑', 'Step out (Shift+F11)', () => act(() => step('out'))),
    runTo: button('dbg-run-to', '⇥', 'Run to selected line', () => act(runToCursor)),
    detach: button('dbg-detach', 'Detach', 'Detach debugger (breakpoints stay saved)', () => act(() => controller.detach()), true),
  };

  const toolbar = h('div', { class: 'dbg-toolbar', role: 'toolbar', 'aria-label': 'Debugger controls' },
    tools.attach, tools.pause, tools.resume,
    h('span', { class: 'dbg-sep', 'aria-hidden': 'true' }),
    tools.over, tools.into, tools.out, tools.runTo,
    h('span', { class: 'dbg-spacer' }),
    tools.detach
  );

  const statusText = h('span', { class: 'dbg-status-text' });
  const engineBadge = h('span', { class: 'dbg-engine-badge', hidden: true });
  const statusBar = h('div', { class: 'dbg-status', role: 'status', 'aria-live': 'polite' }, statusText, engineBadge);
  const snapshotNote = h('p', { class: 'dbg-snapshot', hidden: true });

  const section = (cls, title, ...body) => h('details', { class: `dbg-section ${cls}`, open: true },
    h('summary', {},
      h('span', { class: 'dbg-section-title', text: title }),
      h('span', { class: 'dbg-section-count' })
    ),
    ...body
  );

  // Exception section
  const exceptionBody = h('div', { class: 'dbg-exception-body' });
  const exceptionSection = section('dbg-exception', 'Exception', exceptionBody);
  exceptionSection.hidden = true;

  // Call Stack section + Force Early Return inline form
  const stackList = h('ol', { class: 'dbg-list dbg-stack', 'aria-label': 'Call stack' });
  const returnInput = h('input', {
    class: 'dbg-input',
    type: 'text',
    placeholder: 'Return value (blank=void, null, 42, true, "text")',
    'aria-label': 'Force early return value',
    spellcheck: 'false',
  });
  const forceReturnForm = h('form', {
    class: 'dbg-return-form',
    hidden: true,
    onsubmit: (e) => { e.preventDefault(); act(forceEarlyReturn); },
  },
    returnInput,
    h('div', { class: 'dbg-mini-actions' },
      h('button', { type: 'button', class: 'cb-button', text: 'Cancel', onclick: () => { U.showReturnForm = false; render(); } }),
      h('button', { type: 'submit', class: 'cb-button cb-primary', text: 'Return now' })
    )
  );
  const forceReturnBtn = h('button', {
    type: 'button',
    class: 'cb-button dbg-return-btn',
    hidden: true,
    text: 'Force early return…',
    title: 'Force the stopped frame to return early with a custom value',
    onclick: () => { U.showReturnForm = !U.showReturnForm; render(); if (U.showReturnForm) returnInput.focus(); },
  });

  // Variables / Locals section
  const varsList = h('ul', { class: 'dbg-list dbg-vars', role: 'tree', 'aria-label': 'Variables' });

  // Watch section
  const watchInput = h('input', {
    class: 'dbg-input dbg-watch-input',
    type: 'text',
    placeholder: 'Add watch expression (e.g. sum + i * 10)',
    'aria-label': 'Watch expression',
    spellcheck: 'false',
    autocomplete: 'off',
  });
  const watchList = h('ul', { class: 'dbg-list dbg-watch', 'aria-label': 'Watch expressions' });

  // Threads section
  const threadsList = h('ul', { class: 'dbg-list dbg-threads', 'aria-label': 'Threads' });

  // Breakpoints section + Exception breakpoint + Field watchpoint mini-forms
  const bpList = h('ul', { class: 'dbg-list dbg-breakpoints', 'aria-label': 'Breakpoints' });

  const excClass = h('input', {
    class: 'dbg-input dbg-exc-class',
    type: 'text',
    placeholder: 'Exception class (empty = any)',
    'aria-label': 'Exception class',
    spellcheck: 'false',
  });
  const excCaught = h('input', { type: 'checkbox', class: 'dbg-exc-caught', checked: true });
  const excUncaught = h('input', { type: 'checkbox', class: 'dbg-exc-uncaught', checked: true });
  const excForm = h('form', {
    class: 'dbg-mini-form',
    hidden: true,
    onsubmit: (e) => { e.preventDefault(); act(addExceptionBreakpoint); },
  },
    excClass,
    h('div', { class: 'dbg-mini-row' },
      h('label', { class: 'dbg-check' }, excCaught, ' Caught'),
      h('label', { class: 'dbg-check' }, excUncaught, ' Uncaught'),
      h('button', { type: 'submit', class: 'cb-button cb-primary', text: 'Add' })
    )
  );

  const fldClass = h('input', {
    class: 'dbg-input',
    type: 'text',
    placeholder: 'Class FQCN (e.g. pkg.MyService)',
    'aria-label': 'Field watchpoint class',
    spellcheck: 'false',
  });
  const fldName = h('input', {
    class: 'dbg-input',
    type: 'text',
    placeholder: 'Field name',
    'aria-label': 'Field name',
    spellcheck: 'false',
  });
  const fldAccess = h('select', { class: 'dbg-select', 'aria-label': 'Field access type' },
    h('option', { value: 'any', text: 'Read & Write' }),
    h('option', { value: 'write', text: 'Write only' }),
    h('option', { value: 'read', text: 'Read only' })
  );
  const fldForm = h('form', {
    class: 'dbg-mini-form',
    hidden: true,
    onsubmit: (e) => { e.preventDefault(); act(addFieldWatchpoint); },
  },
    fldClass,
    h('div', { class: 'dbg-mini-row' }, fldName, fldAccess, h('button', { type: 'submit', class: 'cb-button cb-primary', text: 'Add' }))
  );

  const bpAddBar = h('div', { class: 'dbg-bp-add-bar' },
    h('button', {
      type: 'button',
      class: 'cb-button',
      text: '+ Exception breakpoint',
      onclick: () => {
        excForm.hidden = !excForm.hidden;
        if (!excForm.hidden) { fldForm.hidden = true; excClass.focus(); }
      },
    }),
    h('button', {
      type: 'button',
      class: 'cb-button',
      text: '+ Field watchpoint',
      onclick: () => {
        fldForm.hidden = !fldForm.hidden;
        if (!fldForm.hidden) {
          excForm.hidden = true;
          const docClass = api.document()?.className;
          if (docClass && !fldClass.value) fldClass.value = docClass;
          fldName.focus();
        }
      },
    })
  );

  const sections = {
    exception: exceptionSection,
    stack: section('dbg-stack-section', 'Call Stack', stackList, forceReturnBtn, forceReturnForm),
    vars: section('dbg-vars-section', 'Variables / Locals', varsList),
    watch: section('dbg-watch-section', 'Watch',
      h('form', { class: 'dbg-watch-form', onsubmit: (e) => { e.preventDefault(); addWatch(watchInput.value); } }, watchInput),
      watchList
    ),
    threads: section('dbg-threads-section', 'Threads', threadsList),
    breakpoints: section('dbg-bp-section', 'Breakpoints',
      bpList,
      h('p', { class: 'dbg-hint', text: 'Click gutter to toggle; Shift+click for condition, hit count or logpoint (F9 on selected line).' }),
      bpAddBar,
      excForm,
      fldForm
    ),
  };

  const panel = h('aside', { class: 'dbg', 'aria-label': 'Debugger' },
    toolbar,
    statusBar,
    snapshotNote,
    sections.exception,
    sections.stack,
    sections.vars,
    sections.watch,
    sections.threads,
    sections.breakpoints
  );

  const body = root.querySelector('.cb-body');
  body.append(panel);
  body.classList.add('has-debugger');
  const stage = root.querySelector('.cb-stage');
  const view = root.querySelector('.cb-view');

  // ---- Actions ----
  async function act(fn) {
    try { await fn(); }
    catch (err) { setNote(`${err?.code ? `${err.code}: ` : ''}${err?.message ?? err}`); }
  }

  function setNote(text) {
    U.note = text;
    render();
  }

  const pausedThread = () => U.activeThread ?? controller.paused?.thread ?? null;

  async function resume() {
    if (!controller.paused) return;
    U.showReturnForm = false;
    await controller.command('resume', {});
  }

  async function step(kind) {
    const thread = pausedThread();
    if (!thread) throw Object.assign(new Error('Nothing is paused: set a breakpoint or pause first.'), { code: 'not-paused' });
    U.showReturnForm = false;
    const here = controller.paused?.location;
    const statement = (kind !== 'out' && U.frame === 0 && here?.method)
      ? api.javaStatement?.(here.method, here.pc)
      : null;
    await controller.command('step', {
      thread,
      kind,
      ...(statement ? { method: here.method, pcs: statement.pcs, stops: statement.stops } : {}),
    });
  }

  async function runToCursor() {
    const sel = api.currentSelection();
    const at = sel?.line ? locationAtLine(sel.line) : null;
    if (!at) throw Object.assign(new Error('Select an executable line of a method first.'), { code: 'bad-args' });
    U.showReturnForm = false;
    await controller.command('run-to', {
      thread: pausedThread() ?? undefined,
      method: at.key,
      pc: at.pc,
      ...(at.className ? { className: at.className } : {}),
    });
  }

  async function forceEarlyReturn() {
    const thread = pausedThread();
    if (!thread) throw Object.assign(new Error('No paused thread.'), { code: 'not-paused' });
    const raw = returnInput.value.trim();
    let value;
    if (raw === '') value = undefined;
    else if (raw === 'null') value = null;
    else if (raw === 'true') value = true;
    else if (raw === 'false') value = false;
    else if (/^-?\d+(?:\.\d+)?$/.test(raw)) value = Number(raw);
    else if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) {
      try { value = JSON.parse(raw.startsWith("'") ? `"${raw.slice(1, -1)}"` : raw); }
      catch { value = raw.slice(1, -1); }
    } else {
      value = raw;
    }
    await controller.command('return', { thread, ...(value !== undefined ? { value } : {}) });
    U.showReturnForm = false;
    returnInput.value = '';
    await controller.command('resume', { thread });
  }

  function locationAtLine(line) {
    if (api.locationAt) return api.locationAt(line);
    const d = api.document();
    if (!d || d.kind !== 'class') return null;
    for (const m of d.methods) {
      if (line < m.startLine || line > m.endLine || !m.hasCode) continue;
      const hit = m.pcToLine.find(([, l]) => l >= line);
      if (hit) return { key: m.key, pc: hit[0], line: hit[1], className: d.className };
    }
    return null;
  }

  async function toggleAtLine(line, { shift = false } = {}) {
    const at = locationAtLine(line);
    if (!at) {
      setNote('Breakpoints can only be placed on executable lines (with a hex pc in the gutter).');
      return;
    }
    if (shift) { openPopover(at); return; }
    await controller.toggleAt(at.key, at.pc, { className: at.className, signature: at.signature });
  }

  async function addExceptionBreakpoint() {
    const name = excClass.value.trim();
    const caught = excCaught.checked;
    const uncaught = excUncaught.checked;
    if (!caught && !uncaught) throw Object.assign(new Error('Select caught, uncaught, or both.'), { code: 'bad-args' });
    await controller.setBreakpoint({
      type: 'exception',
      ...(name ? { exceptionClass: name } : {}),
      caught,
      uncaught,
    });
    excClass.value = '';
    excForm.hidden = true;
  }

  async function addFieldWatchpoint() {
    const cls = fldClass.value.trim();
    const field = fldName.value.trim();
    const access = fldAccess.value;
    if (!cls || !field) throw Object.assign(new Error('Provide both class name and field name.'), { code: 'bad-args' });
    await controller.setBreakpoint({
      type: 'field',
      className: cls,
      field,
      access,
    });
    fldName.value = '';
    fldForm.hidden = true;
  }

  function addWatch(expression) {
    const text = String(expression ?? '').trim();
    if (!text || U.watch.includes(text)) { watchInput.value = ''; return; }
    U.watch.push(text);
    if (U.watch.length > 30) U.watch.shift();
    saveWatch();
    watchInput.value = '';
    evaluateWatch().then(render);
  }

  // ---- Gutter markers & code navigation ----
  api.onGutterClick((detail) => {
    if ((detail.tab !== 'bytecode' && detail.tab !== 'java') || !detail.method) return;
    act(() => toggleAtLine(detail.line, { shift: detail.shiftKey }));
  });

  api.onOpen(() => {
    closePopover();
    paintMarkers();
  });

  function paintMarkers() {
    const d = api.document();
    if (!d || d.kind !== 'class') return;
    const markers = new Map();
    for (const bp of controller.breakpoints()) {
      const sites = bp.spec?.type === 'location'
        ? [{ method: bp.spec.method, pc: bp.spec.pc }]
        : (bp.locations ?? []);
      for (const site of sites) {
        if (!site?.method || ownerOfMethodKey(site.method) !== d.descriptor) continue;
        const line = api.lineForPc(site.method, site.pc);
        if (line && markers.get(line) !== 'breakpoint') {
          markers.set(line, bp.enabled === false ? 'disabled' : 'breakpoint');
        }
      }
    }
    const here = currentLocation();
    if (here?.method && ownerOfMethodKey(here.method) === d.descriptor) {
      const line = api.lineForPc(here.method, here.pc);
      if (line) markers.set(line, 'current');
    }
    api.setMarkers([...markers].map(([line, kind]) => ({ line, kind })));
  }

  function currentLocation() {
    const p = controller.paused;
    if (!p) return null;
    const f = U.frames?.frames?.[U.frame];
    return (f && !f.host) ? f : (p.location ?? null);
  }

  async function reveal(location) {
    if (!location) return;
    const descriptor = location.method
      ? ownerOfMethodKey(location.method)
      : (location.className ? toDescriptor(location.className) : null);
    if (!descriptor) return;
    const key = `${location.method || location.className}@${location.pc ?? location.line ?? ''}`;
    if (U.openKey === key && api.currentSelection()?.descriptor === descriptor) {
      paintMarkers();
      return;
    }
    if (!isVisible()) { U.dirty = true; return; }
    U.openKey = key;
    try {
      await api.open(descriptor, {
        method: location.method || location.methodName || null,
        pc: location.pc ?? null,
        line: location.pc === undefined ? (location.line ?? null) : null,
      });
    } catch (err) {
      setNote(`Cannot display paused class: ${err?.message ?? err}`);
    }
    paintMarkers();
  }

  // ---- Condition / Hit count / Logpoint Popover ----
  function openPopover(at) {
    closePopover();
    const existing = controller.breakpointAt(at.key, at.pc);
    const spec = existing?.spec ?? {};
    const field = (label, cls, value, placeholder) => {
      const input = h('input', {
        class: `dbg-input ${cls}`,
        type: 'text',
        placeholder,
        spellcheck: 'false',
        autocomplete: 'off',
      });
      input.value = value ?? '';
      return h('label', { class: 'dbg-pop-field' }, h('span', { text: label }), input);
    };

    const condition = field('Condition', 'dbg-pop-condition', spec.condition, 'i > 3 && name != null');
    const hits = field('Hit count', 'dbg-pop-hits', spec.hitCondition, '5, >= 5, > 5, == 5, % 5');
    const log = field('Logpoint message', 'dbg-pop-log', spec.logMessage, 'i={i} sum={sum} (logs without pausing)');
    const where = h('p', {
      class: 'dbg-pop-where',
      text: `${simpleName(toDotted(ownerOfMethodKey(at.key)))}.${at.key.slice(at.key.indexOf('->') + 2)} @ pc ${at.pc}`,
    });

    const save = async () => {
      const condVal = condition.querySelector('input').value.trim();
      const hitsVal = hits.querySelector('input').value.trim();
      const logVal = log.querySelector('input').value;
      const spec2 = {
        type: 'location',
        method: at.key,
        pc: at.pc,
        ...(at.className ? { className: at.className } : {}),
        ...(condVal ? { condition: condVal } : {}),
        ...(hitsVal ? { hitCondition: hitsVal } : {}),
        ...(logVal.trim() ? { logMessage: logVal } : {}),
      };
      if (existing) await controller.removeBreakpoint(existing.id);
      await controller.setBreakpoint(spec2);
      closePopover();
    };

    const form = h('form', {
      class: 'dbg-popover',
      role: 'dialog',
      'aria-label': 'Breakpoint options',
      onsubmit: (e) => { e.preventDefault(); act(save); },
      onkeydown: (e) => { if (e.key === 'Escape') { e.preventDefault(); closePopover(); } },
    },
      where, condition, hits, log,
      h('div', { class: 'dbg-pop-actions' },
        existing ? h('button', {
          type: 'button',
          class: 'cb-button dbg-pop-remove',
          text: 'Remove',
          onclick: () => act(async () => { await controller.removeBreakpoint(existing.id); closePopover(); }),
        }) : null,
        h('button', { type: 'button', class: 'cb-button', text: 'Cancel', onclick: () => closePopover() }),
        h('button', { type: 'submit', class: 'cb-button cb-primary dbg-pop-save', text: existing ? 'Save' : 'Add breakpoint' })
      )
    );

    const line = api.lineForPc(at.key, at.pc) ?? at.line ?? 1;
    const lineTop = (line - 1) * 19 - (view?.scrollTop ?? 0);
    const room = view?.clientHeight ?? 360;
    const FORM_H = 210;
    form.style.top = `${Math.max(4, lineTop + 22 + FORM_H > room ? Math.max(4, lineTop - FORM_H - 4) : lineTop + 22)}px`;
    (stage ?? panel).append(form);
    U.popover = form;
    form.querySelector('input').focus();
  }

  function closePopover() {
    U.popover?.remove();
    U.popover = null;
  }

  // ---- Paused inspection ----
  async function refreshPaused() {
    const p = controller.paused;
    const seq = ++U.seq;
    if (!p) {
      U.frames = null;
      U.locals = null;
      U.frame = 0;
      U.activeThread = null;
      U.openKey = null;
      U.showReturnForm = false;
      render();
      return;
    }
    if (U.lastPausedSeq !== p.seq) {
      U.lastPausedSeq = p.seq;
      U.frame = 0;
      U.activeThread = p.thread;
      U.expanded.clear();
      U.showReturnForm = false;
    }
    const threadId = U.activeThread ?? p.thread;
    try {
      const [frames, threads] = await Promise.all([
        controller.command('frames', { thread: threadId, count: 64 }),
        controller.command('threads'),
      ]);
      if (seq !== U.seq) return;
      U.frames = frames;
      U.threads = Array.isArray(threads) ? threads : [];
      await loadLocals(seq);
      await evaluateWatch();
    } catch (err) {
      if (seq === U.seq) U.note = `${err?.message ?? err}`;
    }
    if (seq !== U.seq) return;
    render();
    await reveal(currentLocation());
  }

  async function loadLocals(seq = U.seq) {
    const thread = pausedThread();
    if (!thread) return;
    const f = U.frames?.frames?.[U.frame];
    if (!f || f.host) {
      U.locals = { locals: [], note: f?.host ? 'Host runtime frame: no Java locals.' : '' };
      return;
    }
    try {
      const out = await controller.command('locals', { thread, frame: U.frame });
      if (seq === U.seq) U.locals = out;
    } catch (err) {
      if (seq === U.seq) U.locals = { locals: [], note: err?.message ?? String(err) };
    }
  }

  async function evaluateWatch() {
    const thread = pausedThread();
    U.watchValues = new Map();
    if (!thread) return;
    for (const expression of U.watch) {
      try {
        const res = await controller.command('evaluate', { thread, frame: U.frame, expression });
        U.watchValues.set(expression, { ok: true, ...res });
      } catch (err) {
        U.watchValues.set(expression, { ok: false, error: err?.message ?? String(err) });
      }
    }
  }

  async function chooseFrame(index) {
    U.frame = index;
    U.expanded.clear();
    const seq = ++U.seq;
    await loadLocals(seq);
    await evaluateWatch();
    if (seq !== U.seq) return;
    render();
    await reveal(currentLocation());
  }

  async function chooseThread(threadId) {
    U.activeThread = String(threadId);
    U.frame = 0;
    U.expanded.clear();
    await refreshPaused();
  }

  async function expand(handle, row) {
    if (U.expanded.has(handle)) { U.expanded.delete(handle); render(); return; }
    try {
      const out = await controller.command('inspect', { handle, options: { depth: 1, maxFields: 100, maxItems: 50 } });
      U.expanded.set(handle, out);
    } catch (err) {
      U.expanded.set(handle, { error: err?.message ?? String(err) });
    }
    render();
    row?.focus?.();
  }

  async function setLocal(local, text) {
    const thread = pausedThread();
    if (!thread) return;
    let value = text.trim();
    if (local.type === 'boolean') value = value === 'true';
    else if (local.type === 'char') value = value.replace(/^'(.*)'$/, '$1');
    else if (PRIMITIVES.has(local.type)) {
      const n = Number(value);
      if (!Number.isFinite(n)) throw Object.assign(new Error(`${value} is not a ${local.type}`), { code: 'bad-args' });
      value = (local.type === 'long' && !Number.isSafeInteger(n)) ? value : n;
    } else if (local.type === 'java.lang.String') {
      value = value.replace(/^"(.*)"$/, '$1');
    }
    await controller.command('set-local', { thread, frame: U.frame, name: local.name, value });
    await loadLocals();
    await evaluateWatch();
    render();
  }

  // ---- Rendering ----
  const setCount = (sec, text) => { sec.querySelector('.dbg-section-count').textContent = text; };

  function render() {
    const st = controller.state();
    const p = st.paused;
    const attached = st.attached;
    const held = Boolean(p);
    const engineLabel = st.engine === 'local-java' ? 'Local Java · JDWP' : st.engine === 'browser-js' ? 'Browser JS VM' : '';

    tools.attach.hidden = attached;
    tools.detach.hidden = !attached;
    tools.pause.disabled = !attached || held;
    tools.resume.disabled = !held;
    tools.over.disabled = !held;
    tools.into.disabled = !held;
    tools.out.disabled = !held;
    tools.runTo.disabled = !held;

    panel.dataset.state = held ? 'paused' : attached ? 'running' : 'detached';
    if (U.note) {
      statusText.textContent = U.note;
      U.note = '';
    } else if (held) {
      const loc = p.location;
      const where = `${simpleName(loc?.className || ownerOfMethodKey(loc?.method) || '?')}.${loc?.methodName ?? '?'}${loc?.line ? `:${loc.line}` : ''}`;
      statusText.textContent = `Paused at ${where} (${pauseReasonText(p)}; thread ${p.threadName ?? p.thread})`;
    } else if (attached) {
      statusText.textContent = `Running · ${st.breakpoints.length} breakpoint${st.breakpoints.length === 1 ? '' : 's'}`;
    } else {
      statusText.textContent = 'Not attached · click a gutter line to set a breakpoint';
    }
    engineBadge.hidden = !engineLabel;
    engineBadge.textContent = engineLabel;

    // Snapshot fallback notice
    const snap = st.lastSnapshot;
    snapshotNote.hidden = !snap || held;
    if (snap && !held) {
      snapshotNote.textContent = `Snapshot only (no stepping): stopped at ${simpleName(snap.location?.className)}.${snap.location?.methodName ?? '?'} line ${snap.location?.line ?? '?'} (${snap.why ?? 'SharedArrayBuffer unavailable'}). Serve with COOP/COEP headers or use Local Java for full stepping.`;
    }

    // Exception details
    const ex = p?.exception;
    exceptionSection.hidden = !ex;
    if (ex) {
      exceptionBody.replaceChildren(
        h('p', { class: 'dbg-exc-type', text: ex.type ?? 'Exception' }),
        ex.message ? h('p', { class: 'dbg-exc-message', text: ex.message }) : null,
        h('p', {
          class: 'dbg-exc-meta',
          text: ex.caught
            ? `Caught${ex.catchLocation ? ` in ${simpleName(ex.catchLocation.className)}.${ex.catchLocation.methodName}:${ex.catchLocation.line ?? '?'}` : ''}`
            : 'Uncaught exception',
        }),
        ex.handle ? h('button', { type: 'button', class: 'cb-link', text: 'Inspect exception object', onclick: () => act(() => expand(ex.handle)) }) : null,
        ex.handle && U.expanded.has(ex.handle) ? objectRows(U.expanded.get(ex.handle), 0) : null
      );
    }

    // Call stack & Force early return
    const frames = held ? (U.frames?.frames ?? []) : [];
    setCount(sections.stack, frames.length ? `${frames.length}${U.frames?.total > frames.length ? ` of ${U.frames.total}` : ''}` : '');
    stackList.replaceChildren(...(held
      ? frames.map((f, idx) => h('li', {
          class: `dbg-frame${idx === U.frame ? ' is-current' : ''}${f.host ? ' is-host' : ''}`,
          tabindex: '0',
          role: 'button',
          'aria-current': idx === U.frame ? 'true' : null,
          onclick: () => act(() => chooseFrame(idx)),
          onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); act(() => chooseFrame(idx)); } },
        },
          f.host
            ? h('span', { class: 'dbg-frame-name', text: 'host runtime' })
            : [
                h('span', { class: 'dbg-frame-name', text: `${simpleName(f.className || ownerOfMethodKey(f.method))}.${f.methodName}` }),
                h('span', { class: 'dbg-frame-where', text: `${f.source ?? ''}${f.line ? `:${f.line}` : ''} · pc ${f.pc ?? 0}` }),
              ]
        ))
      : [h('li', { class: 'dbg-empty', text: attached ? 'Running. Stack appears when paused.' : 'Not attached.' })]
    ));
    forceReturnBtn.hidden = !(held && !ex && frames.length > 0 && U.frame === 0);
    forceReturnForm.hidden = !(held && !ex && U.showReturnForm);

    // Variables / Locals
    const locals = held ? (U.locals?.locals ?? []) : [];
    setCount(sections.vars, locals.length ? String(locals.length) : '');
    varsList.replaceChildren(...(held
      ? (locals.length
          ? locals.map((loc) => localRow(loc))
          : [h('li', { class: 'dbg-empty', text: U.locals?.note || (U.locals?.debugInfo === false ? 'No debug variable names; see slots.' : 'No locals in this frame.') })])
      : []
    ));
    if (held && U.locals?.debugInfo === false && Array.isArray(U.locals.registers) && U.locals.registers.length) {
      varsList.append(...U.locals.registers.map((r) => localRow({
        name: r.alias ? `${r.register} (${r.alias})` : r.register,
        type: null,
        value: r.value,
        kind: 'register',
        readOnly: true,
      })));
    }

    // Watch
    setCount(sections.watch, U.watch.length ? String(U.watch.length) : '');
    watchList.replaceChildren(...U.watch.map((expression) => {
      const val = U.watchValues.get(expression);
      const shown = !held ? { text: '(not paused)', kind: 'muted' }
        : !val ? { text: '…', kind: 'muted' }
        : val.ok ? valueText(val.value, val.type)
        : { text: val.error, kind: 'error' };
      return h('li', { class: 'dbg-row dbg-watch-row' },
        h('code', { class: 'dbg-name', text: expression }),
        h('span', { class: `dbg-value v-${shown.kind}`, text: shown.text, title: val?.type ?? '' }),
        h('button', {
          type: 'button',
          class: 'dbg-x',
          title: `Remove ${expression}`,
          'aria-label': `Remove watch ${expression}`,
          text: '×',
          onclick: () => { U.watch = U.watch.filter((x) => x !== expression); saveWatch(); render(); },
        })
      );
    }));

    // Threads
    const threads = held ? U.threads : [];
    setCount(sections.threads, threads.length ? String(threads.length) : '');
    threadsList.replaceChildren(...threads.map((t) => {
      const isCurrent = String(t.id) === String(pausedThread());
      return h('li', {
        class: `dbg-row dbg-thread${isCurrent ? ' is-current' : ''}${t.held || t.stop ? ' is-clickable' : ''}`,
        onclick: () => { if (t.held || t.stop) act(() => chooseThread(t.id)); },
      },
        h('span', { class: 'dbg-name', text: t.name || `Thread #${t.id}` }),
        h('span', { class: 'dbg-value v-muted', text: t.stop ? `stopped: ${t.stop.reason}` : t.held ? 'suspended' : (t.state || 'running') })
      );
    }));

    // Breakpoints
    const bps = st.breakpoints;
    setCount(sections.breakpoints, bps.length ? String(bps.length) : '');
    bpList.replaceChildren(...(bps.length ? bps.map((bp) => breakpointRow(bp)) : [h('li', { class: 'dbg-empty', text: 'No breakpoints set.' })]));

    notifyPagePaused(p, st.engine);
    paintMarkers();
  }

  function notifyPagePaused(p, engine) {
    if (!page?.paused) return;
    if (!p) { page.paused(null); return; }
    page.paused({
      ...pausedInfo(p, engine),
      resume: () => act(resume),
      openDebugger: () => { onEnsureVisible(); body.classList.remove('dbg-collapsed'); },
    });
  }

  function localRow(local) {
    const shown = valueText(local.value, local.type);
    const canEdit = !local.readOnly && (PRIMITIVES.has(local.type) || local.type === 'java.lang.String');
    const open = Boolean(shown.handle && U.expanded.has(shown.handle));
    const valueEl = h('span', {
      class: `dbg-value v-${shown.kind}${canEdit ? ' is-editable' : ''}`,
      text: shown.text,
      title: canEdit ? 'Double-click to edit value' : '',
    });
    if (canEdit) valueEl.addEventListener('dblclick', () => editValue(valueEl, local, shown.text));

    const row = h('li', {
      class: 'dbg-row dbg-var',
      role: 'treeitem',
      'aria-expanded': shown.handle ? String(open) : null,
      tabindex: shown.handle ? '0' : null,
    },
      h('span', { class: 'dbg-twist', 'aria-hidden': 'true', text: shown.handle ? (open ? '▾' : '▸') : '' }),
      h('span', { class: 'dbg-name', text: local.name }),
      local.type ? h('span', { class: 'dbg-type', text: simpleName(local.type) }) : null,
      valueEl
    );

    if (shown.handle) {
      row.addEventListener('click', (e) => { if (e.target.closest?.('input')) return; act(() => expand(shown.handle, row)); });
      row.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
          e.preventDefault();
          act(() => expand(shown.handle, row));
        }
      });
    }
    if (open) {
      return h('li', { class: 'dbg-var-group' },
        h('ul', { class: 'dbg-list' }, row, h('li', { class: 'dbg-children', role: 'group' }, objectRows(U.expanded.get(shown.handle), 1)))
      );
    }
    return row;
  }

  function objectRows(obj, depth) {
    if (!obj) return h('p', { class: 'dbg-empty', text: '…' });
    if (obj.error) return h('p', { class: 'dbg-empty v-error', text: obj.error });
    const fieldEntries = obj.fields && typeof obj.fields === 'object' ? Object.entries(obj.fields) : [];
    const seqEntries = Array.isArray(obj.elements)
      ? obj.elements.map((item, i) => [`[${i}]`, item])
      : Array.isArray(obj.items)
        ? obj.items.map((item, i) => [Array.isArray(item) ? String(item[0]) : `[${i}]`, Array.isArray(item) ? item[1] : item])
        : Array.isArray(obj.entries)
          ? obj.entries.map((e) => [JSON.stringify(e.key ?? e[0]), e.value ?? e[1]])
          : [];
    const entries = [...fieldEntries, ...seqEntries];
    const list = h('ul', { class: 'dbg-list dbg-fields', style: `--depth:${depth}` },
      ...entries.slice(0, 100).map(([name, val]) => {
        const shown = valueText(val);
        const open = Boolean(shown.handle && U.expanded.has(shown.handle));
        const row = h('li', { class: 'dbg-row dbg-var', tabindex: shown.handle ? '0' : null },
          h('span', { class: 'dbg-twist', 'aria-hidden': 'true', text: shown.handle ? (open ? '▾' : '▸') : '' }),
          h('span', { class: 'dbg-name', text: name }),
          h('span', { class: `dbg-value v-${shown.kind}`, text: shown.text })
        );
        if (shown.handle) {
          row.addEventListener('click', (e) => { e.stopPropagation?.(); act(() => expand(shown.handle, row)); });
        }
        return (open && depth < 6)
          ? h('li', { class: 'dbg-var-group' }, row, objectRows(U.expanded.get(shown.handle), depth + 1))
          : row;
      })
    );
    if (!entries.length) list.append(h('li', { class: 'dbg-empty', text: `${obj.$type ?? 'object'}: no fields` }));
    return list;
  }

  function editValue(span, local, current) {
    const input = h('input', {
      class: 'dbg-input dbg-edit',
      type: 'text',
      'aria-label': `New value of ${local.name}`,
      spellcheck: 'false',
    });
    input.value = current;
    const done = (commit) => {
      if (input.dataset.done) return;
      input.dataset.done = '1';
      if (commit) act(() => setLocal(local, input.value));
      else render();
    };
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); done(true); }
      else if (e.key === 'Escape') { e.preventDefault(); done(false); }
    });
    input.addEventListener('blur', () => done(false));
    span.replaceChildren(input);
    input.focus();
    input.select?.();
  }

  function breakpointRow(bp) {
    const toggle = h('input', {
      type: 'checkbox',
      class: 'dbg-bp-enabled',
      'aria-label': `Enable breakpoint ${bp.where || bp.id}`,
      checked: bp.enabled !== false,
    });
    toggle.addEventListener('change', () => act(() => controller.enableBreakpoint(bp.id, toggle.checked)));

    const tags = [
      bp.condition || bp.spec?.condition ? `if ${bp.condition || bp.spec.condition}` : null,
      bp.hitCondition || bp.spec?.hitCondition ? `hits ${bp.hitCondition || bp.spec.hitCondition}` : null,
      (bp.logMessage !== undefined || bp.spec?.logMessage !== undefined) ? 'logpoint' : null,
      bp.resolved === false ? 'pending' : null,
      bp.verified === false ? 'unverified' : null,
    ].filter(Boolean);

    let label;
    if (bp.type === 'location') {
      const mStr = String(bp.spec?.method ?? '');
      const cls = simpleName(toDotted(ownerOfMethodKey(mStr) || bp.spec?.className || ''));
      const mName = mStr.includes('->') ? mStr.slice(mStr.indexOf('->') + 2).split('(')[0] : (bp.locations?.[0]?.methodName || '?');
      const ln = bp.locations?.[0]?.line;
      label = `${cls}.${mName}${ln ? `:${ln}` : ''} · pc ${bp.spec?.pc ?? 0}`;
    } else if (bp.type === 'line') {
      label = `${simpleName(bp.spec?.className || '')}${bp.locations?.[0]?.methodName ? `.${bp.locations[0].methodName}` : ''}:${bp.spec?.line}`;
    } else if (bp.type === 'exception') {
      label = `${bp.spec?.exceptionClass ? simpleName(bp.spec.exceptionClass) : 'Any exception'}${bp.spec?.caught === false ? ' (uncaught)' : bp.spec?.uncaught === false ? ' (caught)' : ''}`;
    } else if (bp.type === 'field') {
      label = `${simpleName(bp.spec?.className || '')}.${bp.spec?.field} (${bp.spec?.access || 'any'})`;
    } else {
      label = bp.where || bp.id;
    }

    return h('li', {
      class: `dbg-row dbg-bp${bp.enabled === false ? ' is-disabled' : ''}`,
      'data-id': bp.id,
      title: `${bp.where || label}${bp.message ? `\n${bp.message}` : ''}`,
    },
      toggle,
      h('button', { type: 'button', class: 'dbg-bp-where cb-link', text: label, onclick: () => act(() => showBreakpoint(bp)) }),
      tags.length ? h('span', { class: 'dbg-bp-tags', text: tags.join(' · ') }) : null,
      h('span', { class: 'dbg-bp-hits', text: bp.hits ? `${bp.hits}×` : '' }),
      h('button', {
        type: 'button',
        class: 'dbg-x',
        title: 'Remove breakpoint',
        'aria-label': `Remove breakpoint ${label}`,
        text: '×',
        onclick: () => act(() => controller.removeBreakpoint(bp.id)),
      })
    );
  }

  async function showBreakpoint(bp) {
    const site = bp.spec?.type === 'location'
      ? { method: bp.spec.method, pc: bp.spec.pc }
      : bp.locations?.[0];
    onEnsureVisible();
    if (!site?.method) {
      if (bp.spec?.className) await api.open(toDescriptor(bp.spec.className), { line: bp.spec.line ?? null });
      return;
    }
    const owner = ownerOfMethodKey(site.method) || (bp.spec?.className ? toDescriptor(bp.spec.className) : null);
    if (owner) await api.open(owner, { method: site.method, pc: site.pc });
    paintMarkers();
  }

  // ---- Keyboard shortcuts: F8 Resume, F9 Toggle BP, F10 Over, F11 Into, Shift+F11 Out ----
  const keyTarget = doc.documentElement ?? doc;
  keyTarget.addEventListener('keydown', (event) => {
    const key = event.key;
    if (!['F8', 'F9', 'F10', 'F11'].includes(key)) return;
    if (key === 'F9') {
      if (!isVisible()) return;
      const sel = api.currentSelection();
      if (!sel?.line || sel.kind !== 'class') return;
      event.preventDefault();
      act(() => toggleAtLine(sel.line));
      return;
    }
    if (!controller.paused) return;
    event.preventDefault();
    if (key === 'F8') act(resume);
    else if (key === 'F10') act(() => step('over'));
    else if (key === 'F11') act(() => step(event.shiftKey ? 'out' : 'into'));
  });

  // ---- React to controller changes ----
  let javaPrepared = false;
  controller.onChange((st) => {
    if (st.attached && !javaPrepared) { javaPrepared = true; api.prepareJava?.(); }
    if (!st.attached) javaPrepared = false;
    const p = st.paused;
    notifyPagePaused(p, st.engine);
    if (!isVisible()) {
      U.dirty = true;
      return;
    }
    if ((p?.seq ?? null) !== U.lastPausedSeq || (!p && U.frames)) {
      refreshPaused();
    } else {
      render();
    }
  });

  function onShown() {
    if (U.dirty) {
      U.dirty = false;
      refreshPaused();
    } else {
      render();
    }
  }

  render();

  return {
    render,
    refreshPaused,
    onShown,
    toggleAtLine,
    locationAtLine,
    chooseFrame,
    addWatch,
    openPopover,
    closePopover,
    get state() { return U; },
    get panel() { return panel; },
  };
}
