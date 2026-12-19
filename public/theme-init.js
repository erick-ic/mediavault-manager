(function () {
  try {
    var mode = localStorage.getItem('mediavault.themeMode') || 'system';
    var accent = localStorage.getItem('mediavault.accentColor') || 'blue';
    var customHex = localStorage.getItem('mediavault.customAccentHex');
    var prefersDark =
      window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
    var resolved = mode === 'system' ? (prefersDark ? 'dark' : 'light') : mode;
    var root = document.documentElement;
    root.dataset.theme = resolved;
    root.dataset.accent = accent;

    if (accent === 'custom' && customHex && /^#[0-9a-fA-F]{6}$/.test(customHex)) {
      var r = parseInt(customHex.slice(1, 3), 16);
      var g = parseInt(customHex.slice(3, 5), 16);
      var b = parseInt(customHex.slice(5, 7), 16);
      var isDark = resolved === 'dark';
      var mix = function (c, target, ratio) {
        return Math.round(c + (target - c) * ratio);
      };
      var toHex = function (rv, gv, bv) {
        return (
          '#' +
          [rv, gv, bv]
            .map(function (v) {
              return Math.max(0, Math.min(255, v)).toString(16).padStart(2, '0');
            })
            .join('')
        );
      };
      var solid = isDark ? toHex(mix(r, 255, 0.16), mix(g, 255, 0.16), mix(b, 255, 0.16)) : customHex;
      var hover = isDark
        ? toHex(mix(r, 255, 0.28), mix(g, 255, 0.28), mix(b, 255, 0.28))
        : toHex(mix(r, 0, 0.14), mix(g, 0, 0.14), mix(b, 0, 0.14));
      root.style.setProperty('--accent-solid', solid);
      root.style.setProperty('--accent-hover', hover);
      root.style.setProperty('--accent-rgb', r + ', ' + g + ', ' + b);
      root.style.setProperty('--accent-soft', 'rgba(' + r + ', ' + g + ', ' + b + ', ' + (isDark ? '0.18' : '0.11') + ')');
      root.style.setProperty('--accent-border', 'rgba(' + r + ', ' + g + ', ' + b + ', ' + (isDark ? '0.35' : '0.26') + ')');
      root.style.setProperty('--accent-text', isDark ? solid : hover);
    }
  } catch (e) {
    // Ignore storage access failures before hydration
  }
})();
