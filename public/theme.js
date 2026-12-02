// Runs before first paint: apply a theme the viewer chose earlier, if any.
// With no saved choice the page follows the operating system setting.
try {
  const saved = localStorage.getItem('ops-dashboard:theme');
  if (saved === 'light' || saved === 'dark') document.documentElement.dataset.theme = saved;
} catch {
  /* storage blocked: follow the OS */
}
