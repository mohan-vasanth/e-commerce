// Applies the saved theme before the page paints (no flash). External file because the CSP blocks inline scripts.
try { var t = localStorage.getItem('lt-theme'); if (t === 'light' || t === 'dark') document.documentElement.setAttribute('data-theme', t); } catch (e) { /* storage unavailable: follow the system */ }
