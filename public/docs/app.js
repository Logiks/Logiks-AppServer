
window.includePartial = async function (el, u) {
  try {
    const res = await fetch(u);
    el.innerHTML = await res.text();
    if (window.Alpine && Alpine.initTree) Alpine.initTree(el);
  } catch (e) { /* offline / missing partial */ }
};
document.addEventListener('alpine:init', function () {
  Alpine.store('ui', {
    theme: document.documentElement.getAttribute('data-theme') || 'light',
    group: document.body.dataset.group || '',
    nav: false,
    toggle() {
      this.theme = this.theme === 'dark' ? 'light' : 'dark';
      localStorage.setItem('docs-theme', this.theme);
      document.documentElement.setAttribute('data-theme', this.theme);
    },
    toggleNav() { this.nav = !this.nav; }
  });
  Alpine.data('tocSpy', function () {
    return {
      init() {
        var links = Array.prototype.slice.call(this.$el.querySelectorAll('a'));
        if (!links.length) return;
        var map = {};
        links.forEach(function (a) { map[a.getAttribute('href').slice(1)] = a; });
        var heads = links.map(function (a) { return document.getElementById(a.getAttribute('href').slice(1)); }).filter(Boolean);
        var obs = new IntersectionObserver(function (entries) {
          entries.forEach(function (e) {
            if (e.isIntersecting) {
              links.forEach(function (l) { l.classList.remove('active'); });
              if (map[e.target.id]) map[e.target.id].classList.add('active');
            }
          });
        }, { rootMargin: '-70px 0px -70% 0px', threshold: 0 });
        heads.forEach(function (h) { obs.observe(h); });
      }
    };
  });
});
