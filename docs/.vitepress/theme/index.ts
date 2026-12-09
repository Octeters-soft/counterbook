// SPDX-License-Identifier: MIT
import type { Theme } from 'vitepress';
import { useData } from 'vitepress';
import DefaultTheme from 'vitepress/theme';
import { defineComponent, h, nextTick, provide } from 'vue';
import './style.css';

// The default theme, in the landing page's colours, with the same theme switch: a circle of the
// new theme grows out of the toggle until it covers the page.
const Layout = defineComponent({
  setup() {
    const { isDark } = useData();

    provide('toggle-appearance', async (event: MouseEvent) => {
      const animate =
        'startViewTransition' in document &&
        matchMedia('(prefers-reduced-motion: no-preference)').matches;
      if (!animate) {
        isDark.value = !isDark.value;
        return;
      }

      const target = event.currentTarget;
      const box = target instanceof Element ? target.getBoundingClientRect() : undefined;
      const x = box ? box.left + box.width / 2 : event.clientX;
      const y = box ? box.top + box.height / 2 : event.clientY;
      const radius = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));

      await document.startViewTransition(async () => {
        isDark.value = !isDark.value;
        await nextTick();
      }).ready;

      document.documentElement.animate(
        { clipPath: [`circle(0px at ${x}px ${y}px)`, `circle(${radius}px at ${x}px ${y}px)`] },
        {
          duration: 700,
          easing: 'cubic-bezier(0.65, 0, 0.35, 1)',
          pseudoElement: '::view-transition-new(root)',
        },
      );
    });

    return () => h(DefaultTheme.Layout);
  },
});

export default {
  extends: DefaultTheme,
  Layout,
} satisfies Theme;
