const setPerfTab = (m) => ['actual', 'shadow', 'paper'].forEach((k) => ($(k + 'Performance').hidden = k !== m));
const navigate = (p) => ['terminal', 'positions', 'performance'].includes(p) && (S.page = p, p === 'performance'
  && S.perf && renderPerfWindow(), document.querySelectorAll('[data-screen]').forEach((e) =>
  (e.hidden = e.dataset.screen !== p)), document.querySelectorAll('[data-page]').forEach((b) => b.dataset.page === p
  ? b.setAttribute('aria-current', 'page') : b.removeAttribute('aria-current')), window.scrollTo(0, 0));
onAll('[data-page],[data-go]', 'click', (b) => navigate(b.dataset.page ?? b.dataset.go));
onAll('[data-perf]', 'click', (b) => setPerfTab(b.dataset.perf));
on('diagnosticToggle', 'click', () => ((i) => (S.page === 'performance' && setPerfTab('shadow'),
  $(i).open = !$(i).open))(S.page === 'positions' ? 'positionDiagnostics' : S.page === 'performance'
  ? 'shadowDiagnostics' : 'diagnostics'));
on('positionPerformance', 'click', () => positionSelected && (navigate('performance'), setPerfTab('actual')));
