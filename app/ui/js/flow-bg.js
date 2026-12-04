import { log } from './bridge.js';
import { readTheme, baseOf, channelsOf } from './theme.js';

// Fond de la page de connexion : une coulée de couleurs qui ondule lentement sous un grain de pellicule.
// Rendu maison en WebGL, aux couleurs du thème ; sans WebGL, la page garde son fond uni.
const MAX_PIXEL_RATIO = 1.5;
const SPEED = 0.00006;
const FRAME_MS = 1000 / 30;
const WHITE = [1, 1, 1];
const VERTEX = 'attribute vec2 p; void main() { gl_Position = vec4(p, 0.0, 1.0); }';
const FRAGMENT = `
precision highp float;
uniform vec2 size;
uniform float time;
uniform vec3 c0, c1, c2, c3, c4;
float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float noise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x), mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x), u.y);
}
float fbm(vec2 p) {
  float value = 0.0, weight = 0.5;
  for (int octave = 0; octave < 4; octave++) { value += weight * noise(p); p = p * 2.03 + 11.7; weight *= 0.5; }
  return value;
}
vec3 ramp(float v) {
  v = clamp(v, 0.0, 1.0) * 4.0;
  vec3 color = mix(c0, c1, smoothstep(0.0, 1.0, v));
  color = mix(color, c2, smoothstep(1.0, 2.0, v));
  color = mix(color, c3, smoothstep(2.0, 3.0, v));
  return mix(color, c4, smoothstep(3.0, 4.0, v));
}
void main() {
  vec2 uv = gl_FragCoord.xy / size;
  vec2 p = (gl_FragCoord.xy - 0.5 * size) / size.y;
  vec2 warp = vec2(fbm(p * 1.2 + time), fbm(p * 1.2 + 4.7 - time * 0.8));
  float fold = fbm(p * 0.9 + 1.8 * warp + time * 0.6);
  float v = dot(uv, vec2(0.45, 0.75)) * 0.7 + fold * 0.8 - 0.52;
  vec3 color = ramp(v) * (0.9 + 0.2 * warp.x);
  color += (hash(gl_FragCoord.xy + fract(time * 400.0) * 91.0) - 0.5) * 0.085;
  gl_FragColor = vec4(color, 1.0);
}`;

const mix = (first, second, ratio) => first.map((channel, index) => channel + (second[index] - channel) * ratio);

function compile(gl, type, source) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error('shader refusé');
  return shader;
}

// Renvoie le canvas à placer derrière le contenu. L'animation s'arrête d'elle-même quand il quitte la page.
export function createFlowBackground(className, { maxPixelRatio = MAX_PIXEL_RATIO } = {}) {
  const canvas = document.createElement('canvas');
  canvas.className = className;
  canvas.setAttribute('aria-hidden', 'true');
  const gl = canvas.getContext('webgl', { antialias: false, alpha: false });
  if (!gl) {
    log('fond animé : WebGL indisponible');
    return canvas;
  }
  let program;
  try {
    program = gl.createProgram();
    gl.attachShader(program, compile(gl, gl.VERTEX_SHADER, VERTEX));
    gl.attachShader(program, compile(gl, gl.FRAGMENT_SHADER, FRAGMENT));
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error('programme refusé');
  } catch (error) {
    log(`fond animé : ${error.message}`);
    return canvas;
  }
  gl.useProgram(program);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  const position = gl.getAttribLocation(program, 'p');
  gl.enableVertexAttribArray(position);
  gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);

  const theme = readTheme();
  const back = channelsOf(baseOf(theme).bg);
  const accent = channelsOf(theme.accent);
  const colors = [back, mix(back, accent, 0.16), mix(back, accent, 0.5), accent, mix(accent, WHITE, 0.6)];
  colors.forEach((color, index) => gl.uniform3fv(gl.getUniformLocation(program, `c${index}`), color));
  const sizeAt = gl.getUniformLocation(program, 'size');
  const timeAt = gl.getUniformLocation(program, 'time');
  const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const origin = performance.now();
  let started = false;
  let drawnAt = -Infinity;

  function draw(now) {
    if (started && !canvas.isConnected) {
      // Sans cela, la surface graphique reste allouée jusqu'au prochain ramasse-miettes.
      gl.getExtension('WEBGL_lose_context')?.loseContext();
      return;
    }
    if (!still && started && now - drawnAt < FRAME_MS - 1) {
      requestAnimationFrame(draw);
      return;
    }
    drawnAt = now;
    started = started || canvas.isConnected;
    const ratio = Math.min(window.devicePixelRatio || 1, maxPixelRatio);
    const width = Math.max(1, Math.round(canvas.clientWidth * ratio));
    const height = Math.max(1, Math.round(canvas.clientHeight * ratio));
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
      gl.viewport(0, 0, width, height);
    }
    gl.uniform2f(sizeAt, width, height);
    gl.uniform1f(timeAt, still ? 0.4 : (now - origin) * SPEED + 0.4);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    if (!still || !started) requestAnimationFrame(draw);
  }
  requestAnimationFrame(draw);
  return canvas;
}
