// Reed-Solomon over GF(256), primitive polynomial 0x11d, first consecutive root alpha^0.
// encode(msg, nsym) -> msg + nsym parity bytes; decode(codeword, nsym) -> corrected
// codeword (Uint8Array) or null when there are more than nsym/2 byte errors.

const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
}

const mul = (a, b) => (a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]]);
const div = (a, b) => (a === 0 ? 0 : EXP[(LOG[a] + 255 - LOG[b]) % 255]);
const pow = (a, p) => EXP[(((LOG[a] * p) % 255) + 255) % 255];
const inv = (a) => EXP[255 - LOG[a]];

// Polynomials are arrays, highest degree first.
function polyScale(p, x) {
  return p.map((c) => mul(c, x));
}
function polyAdd(p, q) {
  const n = Math.max(p.length, q.length);
  const r = new Array(n).fill(0);
  for (let i = 0; i < p.length; i++) r[i + n - p.length] = p[i];
  for (let i = 0; i < q.length; i++) r[i + n - q.length] ^= q[i];
  return r;
}
function polyMul(p, q) {
  const r = new Array(p.length + q.length - 1).fill(0);
  for (let j = 0; j < q.length; j++) for (let i = 0; i < p.length; i++) r[i + j] ^= mul(p[i], q[j]);
  return r;
}
function polyEval(p, x) {
  let y = p[0];
  for (let i = 1; i < p.length; i++) y = mul(y, x) ^ p[i];
  return y;
}

const genCache = new Map();
function generator(nsym) {
  if (!genCache.has(nsym)) {
    let g = [1];
    for (let i = 0; i < nsym; i++) g = polyMul(g, [1, pow(2, i)]);
    genCache.set(nsym, g);
  }
  return genCache.get(nsym);
}

export function rsEncode(msg, nsym) {
  const gen = generator(nsym);
  const out = new Uint8Array(msg.length + nsym);
  out.set(msg);
  const res = Array.from(out);
  for (let i = 0; i < msg.length; i++) {
    const coef = res[i];
    if (coef !== 0) for (let j = 1; j < gen.length; j++) res[i + j] ^= mul(gen[j], coef);
  }
  for (let i = msg.length; i < out.length; i++) out[i] = res[i];
  return out;
}

function syndromes(msg, nsym) {
  const s = new Array(nsym + 1).fill(0); // s[0] is padding
  for (let i = 0; i < nsym; i++) s[i + 1] = polyEval(msg, pow(2, i));
  return s;
}

function errorLocator(synd, nsym) {
  let errLoc = [1];
  let oldLoc = [1];
  const shift = synd.length - nsym;
  for (let i = 0; i < nsym; i++) {
    const K = i + shift;
    let delta = synd[K];
    for (let j = 1; j < errLoc.length; j++) delta ^= mul(errLoc[errLoc.length - 1 - j], synd[K - j]);
    oldLoc = oldLoc.concat([0]);
    if (delta !== 0) {
      if (oldLoc.length > errLoc.length) {
        const newLoc = polyScale(oldLoc, delta);
        oldLoc = polyScale(errLoc, inv(delta));
        errLoc = newLoc;
      }
      errLoc = polyAdd(errLoc, polyScale(oldLoc, delta));
    }
  }
  while (errLoc.length && errLoc[0] === 0) errLoc.shift();
  if ((errLoc.length - 1) * 2 > nsym) return null;
  return errLoc;
}

function findErrors(errLocRev, n) {
  const errs = errLocRev.length - 1;
  const pos = [];
  for (let i = 0; i < n; i++) if (polyEval(errLocRev, pow(2, i)) === 0) pos.push(n - 1 - i);
  return pos.length === errs ? pos : null;
}

function correctErrata(msg, synd, errPos) {
  const coefPos = errPos.map((p) => msg.length - 1 - p);
  let errLoc = [1];
  for (const i of coefPos) errLoc = polyMul(errLoc, polyAdd([1], [pow(2, i), 0]));
  // error evaluator: (synd_rev * errLoc) mod x^(nsym+1)
  const nsymE = errLoc.length - 1;
  const product = polyMul(synd.slice().reverse(), errLoc);
  const errEval = product.slice(product.length - (nsymE + 1)).reverse();

  const X = coefPos.map((c) => pow(2, -(255 - c)));
  const E = new Array(msg.length).fill(0);
  for (let i = 0; i < X.length; i++) {
    const XiInv = inv(X[i]);
    let prime = 1;
    for (let j = 0; j < X.length; j++) if (j !== i) prime = mul(prime, 1 ^ mul(XiInv, X[j]));
    if (prime === 0) return null;
    const y = mul(X[i], polyEval(errEval.slice().reverse(), XiInv));
    E[errPos[i]] = div(y, prime);
  }
  const out = Uint8Array.from(msg);
  for (let i = 0; i < out.length; i++) out[i] ^= E[i];
  return out;
}

export function rsDecode(codeword, nsym) {
  const msg = Array.from(codeword);
  const synd = syndromes(msg, nsym);
  if (synd.every((v) => v === 0)) return Uint8Array.from(msg);
  const errLoc = errorLocator(synd, nsym);
  if (!errLoc) return null;
  const pos = findErrors(errLoc.slice().reverse(), msg.length);
  if (!pos) return null;
  const fixed = correctErrata(msg, synd, pos);
  if (!fixed) return null;
  if (syndromes(Array.from(fixed), nsym).some((v) => v !== 0)) return null;
  return fixed;
}
