// Illustrative data only. The preview has no access to the reader's account.
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
const history = [
  132, 141, 156, 163, 171, 187, 194, 183, 170, 148, 137, 130,
  123, 112, 106, 97, 101, 107, 121, 135, 147, 141, 132, 119,
  112, 108, 102, 104, 101, 100, 99, 98,
  101, 103, 107, 104, 109, 112, 113, 111,
  114, 118, 121, 129, 136, 149, 157, 150,
  147, 139, 135, 128, 122, 115, 111, 104,
  95, 91, 88, 94, 96, 104, 110, 125,
  144, 162, 181, 179, 162, 155, 142, 131,
  121, 118, 108, 103, 89, 79, 73, 83, 95, 99, 106, 108,
  105, 104, 102, 110, 126, 154, 172, 164, 149, 135, 122, 117, 118,
];
const ranges = document.querySelector('.ranges');
const buttons = [...ranges.querySelectorAll('button')];
const trace = document.querySelector('.trace');
const ticks = [...document.querySelectorAll('[data-tick]')];
const description = document.querySelector('#chart-description');
const summary = document.querySelector('#preview-summary');

function update(hours, selected) {
  if (selected.getAttribute('aria-pressed') === 'true') return;
  const values = history.slice(-(hours * 4 + 1));
  const points = values.map((value, index) => {
    const x = Math.round(index * 480 / (values.length - 1));
    const y = Math.round((240 - value) * .8);
    return (index === 0 ? 'M' : 'L') + x + ' ' + y;
  });
  trace.setAttribute('d', points.join(' '));
  if (!reducedMotion.matches && typeof trace.animate === 'function') {
    trace.getAnimations().forEach(animation => animation.cancel());
    trace.animate([{ opacity: .4 }, { opacity: 1 }], {
      duration: 220,
      easing: 'ease-out',
    });
  }

  for (const button of buttons) {
    button.setAttribute('aria-pressed', String(button === selected));
  }
  for (const [index, tick] of ticks.entries()) {
    const minutes = (14 * 60 - hours * 60 + index * hours * 20 + 1440) % 1440;
    const hour = String(Math.floor(minutes / 60)).padStart(2, '0');
    const minute = String(minutes % 60).padStart(2, '0');
    tick.textContent = hour + ':' + minute;
  }
  description.textContent = 'Ultime ' + hours + ' ore. La lettura finale è 118 mg/dL. La fascia evidenziata va da 70 a 180 mg/dL.';
  summary.textContent = 'Mostrate le ultime ' + hours + ' ore.';
}

for (const button of buttons) {
  button.addEventListener('click', () => update(Number(button.dataset.hours), button));
}
ranges.hidden = false;

const figure = document.querySelector('.report-figure');
const reportHour = document.querySelector('#report-hour');
const reportValue = document.querySelector('#report-value');
const reportMarker = document.querySelector('#report-marker');
const reportGuide = document.querySelector('#report-guide');
const reportPoint = document.querySelector('#report-point');
const reportSamples = [...figure.querySelectorAll('.report-values dd')]
  .map(element => Number.parseInt(element.textContent, 10));

function selectReportHour() {
  const hour = Number(reportHour.value);
  const average = reportSamples[hour];
  const time = String(hour).padStart(2, '0') + ':00';
  const x = 20 + hour * 20;
  const y = 20 + (180 - average) * 1.6;
  reportValue.value = time + ' · ' + average + ' mg/dL';
  reportHour.setAttribute('aria-valuetext', time + ', ' + average + ' milligrammi per decilitro');
  reportGuide.setAttribute('d', 'M' + x + ' ' + y + 'V180');
  reportPoint.setAttribute('d', 'M' + x + ' ' + y + 'h.01');
}

if (reportSamples.length === 24 && reportSamples.every(Number.isFinite)) {
  reportHour.addEventListener('input', selectReportHour);
  selectReportHour();
  reportMarker.removeAttribute('visibility');
  reportHour.closest('.report-inspector').hidden = false;
}

if ('IntersectionObserver' in window && !reducedMotion.matches) {
  const observer = new IntersectionObserver(entries => {
    if (entries.some(entry => entry.isIntersecting)) {
      figure.classList.add('entered');
      observer.disconnect();
    }
  }, { threshold: .22 });
  observer.observe(figure);
}
