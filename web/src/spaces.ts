/**
 * Space picker: when the site hosts more than one capture (the Pages workflow
 * and tools/activate_capture.py write artifacts/examples.json), add a selector
 * to the toolbar that reloads the viewer on another space.
 */

export interface SpaceEntry {
  id: string;
  label: string;
}

export function parseCatalogue(doc: unknown): SpaceEntry[] {
  const list = (doc as { examples?: unknown[] } | null)?.examples;
  if (!Array.isArray(list)) return [];
  const out: SpaceEntry[] = [];
  for (const raw of list) {
    const r = raw as Record<string, unknown> | null;
    if (!r || typeof r.id !== 'string' || !/^[\w.-]+$/.test(r.id)) continue;
    out.push({ id: r.id, label: typeof r.label === 'string' && r.label ? r.label : r.id });
  }
  return out;
}

export async function mountSpacePicker(bar: HTMLElement, current: string, baseUrl: string): Promise<void> {
  let spaces: SpaceEntry[] = [];
  try {
    const res = await fetch(`${baseUrl}artifacts/examples.json`);
    if (res.ok) spaces = parseCatalogue(await res.json());
  } catch {
    return;
  }
  if (spaces.length < 2) return;
  const select = document.createElement('select');
  select.id = 'wf-space';
  select.setAttribute('aria-label', 'Switch space');
  for (const s of spaces) {
    const o = document.createElement('option');
    o.value = s.id;
    o.textContent = s.label.toUpperCase();
    o.selected = s.id === current;
    select.append(o);
  }
  select.addEventListener('change', () => {
    const url = new URL(location.href);
    for (const k of ['poi', 'nav', 'q', 'anchor', 'props', 't']) url.searchParams.delete(k);
    url.searchParams.set('capture', select.value);
    location.href = url.toString();
  });
  bar.prepend(select);
}
