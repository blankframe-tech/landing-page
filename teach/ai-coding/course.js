// Lesson 2 token calculator, shared by the English and Bangla pages.
// Model: every agent turn re-sends the whole context so far. Turn t of a session
// sends start + t*growth input tokens and writes `OUT` output tokens.
const OUT = 800;          // output tokens per turn (assumption stated on the page)
const CACHE_READ = 0.1;   // cached input billed at ~10% of the input price (typical; varies by provider)

function sessionCost({ pin, pout, turns, start, growth, cache, split }) {
  let inTok = 0, usd = 0;
  const bars = [];
  for (let t = 0; t < turns; t++) {
    const k = t % split;                     // turn index inside the current session
    const ctx = start + k * growth;
    const fresh = cache ? (k === 0 ? start : growth) : ctx;
    inTok += ctx;
    usd += (fresh + (ctx - fresh) * CACHE_READ) * pin / 1e6 + OUT * pout / 1e6;
    bars.push({ ctx, fresh });
  }
  return { inTok, usd, bars };
}

// Self-check: 40 turns, 15k start, +3k a turn, one session, no cache = 2.94M input tokens.
console.assert(sessionCost({ pin: 3, pout: 15, turns: 40, start: 15000, growth: 3000, cache: false, split: 40 }).inTok === 2940000, 'token model drifted');

const calc = document.getElementById('calc');
if (calc) {
  const bn = document.documentElement.lang === 'bn';
  const loc = bn ? 'bn-BD' : 'en-US';
  const $ = id => calc.querySelector('#' + id);
  const num = id => Math.max(0, parseFloat($(id).value) || 0);
  const fmt = (n, d = 0) => n.toLocaleString(loc, { maximumFractionDigits: d, minimumFractionDigits: d });
  const mtok = n => n >= 1e6 ? fmt(n / 1e6, 2) + 'M' : fmt(n / 1e3, 0) + 'k';

  $('preset').addEventListener('change', e => {
    const [i, o] = e.target.value.split(',');
    if (i !== undefined && o !== undefined) { $('pin').value = i; $('pout').value = o; }
    draw();
  });

  function draw() {
    const turns = Math.min(200, Math.max(1, Math.round(num('turns'))));
    const r = sessionCost({
      pin: num('pin'), pout: num('pout'), turns,
      start: num('start') * 1000, growth: num('growth') * 1000,
      cache: $('cache').checked, split: Math.max(1, Math.round(num('split')) || turns),
    });
    $('o-tok').textContent = mtok(r.inTok);
    $('o-usd').textContent = '$' + fmt(r.usd, 2);
    $('o-bdt').textContent = '৳' + fmt(r.usd * num('rate'));

    // Staircase: one bar per turn; the accent part is what was billed at full price.
    const svg = $('stairs'), W = 600, H = 200, max = Math.max(...r.bars.map(b => b.ctx), 1);
    const bw = W / r.bars.length;
    let s = '';
    r.bars.forEach((b, i) => {
      const h = b.ctx / max * (H - 10), hf = b.fresh / max * (H - 10), x = i * bw;
      s += `<rect class="f-soft" x="${x + bw * 0.12}" y="${H - h}" width="${bw * 0.76}" height="${h}" rx="1"/>`;
      s += `<rect class="f-accent" x="${x + bw * 0.12}" y="${H - hf}" width="${bw * 0.76}" height="${hf}" rx="1"/>`;
    });
    svg.innerHTML = `<line class="s-line" x1="0" y1="${H}" x2="${W}" y2="${H}"/>` + s;
  }
  calc.addEventListener('input', draw);
  draw();
}
