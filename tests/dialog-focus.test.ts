// DLG-1: the focus stays in an open dialog when the focused button goes away or is disabled.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { defineComponent, nextTick, ref } from 'vue';
import Dialog from '../src/components/ui/Dialog.vue';
import InstallOverlay from '../src/components/shell/InstallOverlay.vue';

const Host = defineComponent({
  components: { Dialog, InstallOverlay },
  setup: () => ({ first: ref(false), second: ref(false), overlay: ref(false), button: ref(true), off: ref(false), inner: ref(true) }),
  template: `
    <button id="opener" @click="first = true">open</button>
    <Dialog v-model:open="first" title="First"><button v-if="button" id="a" :disabled="off">a</button><button id="b">b</button></Dialog>
    <Dialog v-model:open="second" title="Second"><button v-if="inner" id="c">c</button></Dialog>
    <InstallOverlay :open="overlay" />`,
});

let w: VueWrapper;
const vm = () => w.vm as unknown as Record<'first' | 'second' | 'overlay' | 'button' | 'off' | 'inner', boolean>;
const el = (id: string) => document.getElementById(id) as HTMLElement;
const panels = () => [...document.querySelectorAll<HTMLElement>('[role="dialog"]')];
const active = () => document.activeElement;

beforeEach(async () => {
  w = mount(Host, { attachTo: document.body, global: { stubs: { transition: true } } });
  el('opener').focus();
  el('opener').click();
  await flushPromises();
  expect(active()).toBe(el('a'));
});
afterEach(() => {
  w.unmount();
  document.body.innerHTML = '';
});

function press(key: string): void {
  active()!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
}

describe('Dialog keeps the focus (DLG-1)', () => {
  it('takes the focus when the focused button goes away; Esc then closes and the opener gets the focus back', async () => {
    vm().button = false;
    await flushPromises();
    expect(active()).toBe(panels()[0]);
    press('Escape');
    await flushPromises();
    expect(panels()).toHaveLength(0);
    expect(active()).toBe(el('opener'));
  });

  it('Shift+Tab from the panel goes to its last button, not to the page behind', async () => {
    vm().button = false;
    await flushPromises();
    const ev = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true });
    active()!.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(true);
    expect(active()).toBe(el('b'));
  });

  it('takes the focus when the focused button is disabled', async () => {
    vm().off = true;
    await flushPromises();
    expect(active()).toBe(panels()[0]);
  });

  it('leaves the focus where it is when another part of the dialog changes', async () => {
    el('b').focus();
    vm().button = false;
    await flushPromises();
    expect(active()).toBe(el('b'));
  });

  it('only the dialog on top takes the focus, and the one below gets it when its opener button is gone', async () => {
    vm().second = true;
    await flushPromises();
    expect(active()).toBe(el('c'));
    el('c').blur();
    vm().button = false; // the lower one changes while the focus is on <body>
    await flushPromises();
    expect(active()).toBe(document.body);
    vm().inner = false;
    await flushPromises();
    expect(active()).toBe(panels()[1]);
    vm().second = false;
    await flushPromises();
    expect(panels()).toHaveLength(1);
    expect(active()).toBe(panels()[0]);
  });

  it('never takes the focus from the install overlay, and has it again after the overlay closes', async () => {
    vm().overlay = true;
    vm().button = false;
    await flushPromises();
    const overlay = document.querySelector('[role="alertdialog"]');
    expect(active()).toBe(overlay);
    vm().button = true;
    await flushPromises();
    expect(active()).toBe(overlay);
    (active() as HTMLElement).blur();
    vm().button = false;
    await flushPromises();
    expect(panels()[0].contains(active())).toBe(false); // inert behind the overlay
    vm().overlay = false;
    vm().button = true;
    await flushPromises();
    await nextTick();
    expect(panels()[0].contains(active())).toBe(true);
  });

  it('a closed or unmounted dialog no longer holds the top place', async () => {
    vm().second = true;
    await flushPromises();
    vm().second = false;
    await flushPromises();
    el('a').focus();
    vm().button = false;
    await flushPromises();
    expect(active()).toBe(panels()[0]);
    w.unmount();
    w = mount(Host, { attachTo: document.body, global: { stubs: { transition: true } } });
    el('opener').click();
    await flushPromises();
    vm().button = false;
    await flushPromises();
    expect(active()).toBe(panels()[0]);
  });
});

describe('A dialog that replaces another one above a third (DLG-2)', () => {
  const Stack = defineComponent({
    components: { Dialog },
    setup: () => ({ base: ref(true), paste: ref(false), confirm: ref(false) }),
    // Confirm comes first, as in App.vue: it notes who had the focus before Paste has closed.
    template: `
      <Dialog v-model:open="confirm" title="Confirm"><button id="s-use">use</button></Dialog>
      <Dialog v-model:open="base" title="Base"><button id="s-open" @click="paste = true">paste</button></Dialog>
      <Dialog v-model:open="paste" title="Paste"><button id="s-submit" @click="paste = false; confirm = true">read</button></Dialog>`,
  });

  it('gives the focus back to the third one, not to the dialog that is still fading out', async () => {
    // The middle dialog never finishes its leave transition, as on a slow machine: its button stays connected.
    const s = mount(Stack, { attachTo: document.body, global: { stubs: { transition: false } } });
    try {
      vm().first = false;
      await flushPromises();
      s.vm.base = false; await flushPromises(); s.vm.base = true; await flushPromises();
      el('s-open').focus(); el('s-open').click(); await flushPromises();
      expect(active()).toBe(el('s-submit'));
      el('s-submit').click(); await flushPromises();
      expect(active()).toBe(el('s-use'));
      expect(el('s-submit').isConnected).toBe(true); // the case under test
      press('Escape'); await flushPromises();
      expect(active()).toBe(el('s-open'));
    } finally { s.unmount(); }
  });
});
