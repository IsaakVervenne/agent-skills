// Set by the `themes` entries of shots.config.mjs, the way a real app remembers a theme.
document.documentElement.dataset.theme = localStorage.getItem('harbour-theme') ?? 'light';
document.addEventListener('click', (e) => {
  if (!e.target.closest('#only-late')) return;
  document.querySelector('#berths').outerHTML = '<div class="card empty"><strong>No late boats</strong><span class="muted">Every boat arrived on time today.</span></div>';
});
