// Fond animé de la rétrospective : un champ de formes (taches, ondes, spirale) colorié par paliers, comme une image thermique.
const SCENES = 3;
const TRANSITION_MS = 1400;
const MAX_PIXEL_RATIO = 1.5;
// Les formes dérivent lentement : trente images par seconde suffisent et divisent le travail du GPU.
const FRAME_MS = 1000 / 30;
// Les cinq paliers, du halo extérieur au cœur, puis le fond : violet, bleu clair, liseré vert, menthe pâle, orange.
const BANDS = ['#5a43cc', '#86b6f6', '#688f12', '#d5f2ea', '#fbbd55'];
const BACK = '#1b1b1b';
const rgb = (hex) => [1, 3, 5].map((start) => Number.parseInt(hex.slice(start, start + 2), 16) / 255);

const VERTEX = 'attribute vec2 p;void main(){gl_Position=vec4(p,0.,1.);}';
const FRAGMENT = `
precision highp float;
uniform vec2 uRes;
uniform float uTime;
uniform float uScene;
uniform float uCalm;
uniform float uZoom;
uniform vec2 uShift;
uniform float uClear;
uniform vec3 uBand[5];
uniform vec3 uBack;
float hash(vec2 p){return fract(sin(dot(p,vec2(127.1,311.7)))*43758.5453);}
float noise(vec2 p){vec2 i=floor(p),f=fract(p);f=f*f*(3.-2.*f);
  return mix(mix(hash(i),hash(i+vec2(1.,0.)),f.x),mix(hash(i+vec2(0.,1.)),hash(i+vec2(1.,1.)),f.x),f.y);}
float blobs(vec2 p,float t){float f=0.;
  for(int i=0;i<6;i++){float k=float(i);vec2 c=vec2(sin(t*.31+k*2.1)*.62,cos(t*.23+k*1.7)*.3-.05);
    f+=(.035+.012*sin(k*3.1))/(dot(p-c,p-c)+.03);}
  return clamp(f*.42,0.,1.);}
float ripples(vec2 p,float t){vec2 q=vec2(p.x,(p.y+.1)*2.4);float r=length(q);
  float w=sin(r*10.-t*1.5)*.5+.5;
  return w*smoothstep(1.7,.15,r)*smoothstep(-.1,.45,q.y);}
float spiral(vec2 p,float t){float c=cos(.42),s=sin(.42);vec2 q=vec2(p.x*c-p.y*s,(p.x*s+p.y*c)*1.9);
  float r=length(q);float w=sin(atan(q.y,q.x)+log(r+.04)*6.5-t*1.1)*.5+.5;
  return w*smoothstep(.98,.55,r);}
float scene(float id,vec2 p,float t){id=mod(id,3.);
  if(id<.5)return blobs(p,t);
  if(id<1.5)return ripples(p,t);
  return spiral(p,t);}
void main(){
  vec2 p=(gl_FragCoord.xy-.5*uRes)/uRes.y;
  vec2 centre=p;
  p=(p-uShift*vec2(uRes.x/uRes.y,1.))/uZoom;
  float t=uTime;
  p+=.07*vec2(noise(p*2.4+t*.12)-.5,noise(p*2.4-t*.1+7.)-.5);
  float from=floor(uScene);
  float f=mix(scene(from,p,t),scene(from+1.,p,t),smoothstep(0.,1.,fract(uScene)));
  f+=.05*(noise(p*5.+t*.2)-.5);
  f*=1.-uCalm*smoothstep(.6,.25,length((centre-vec2(0.,.06))*vec2(.5,1.4)));
  vec3 col=uBack;
  col=mix(col,uBand[0],smoothstep(.16,.33,f));
  col=mix(col,uBand[1],smoothstep(.33,.45,f));
  col=mix(col,uBand[2],smoothstep(.45,.5,f));
  col=mix(col,uBand[3],smoothstep(.5,.6,f));
  col=mix(col,uBand[4],smoothstep(.84,.94,f));
  float a=mix(1.,smoothstep(.16,.33,f),uClear);
  gl_FragColor=vec4(col*a,a);
}`;

function compile(gl, type, source) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader) ?? 'shader');
  return shader;
}

// `shift` décale les formes en fraction de la largeur et de la hauteur, `calm` éteint le champ sous le texte central,
// `clear` laisse voir ce qui est derrière le canvas en dehors des formes.
// Renvoie null si WebGL est indisponible : la rétrospective garde alors son fond uni.
export function createThermal(canvas, { still = false, calm = 0, zoom = 1, shift = [0, 0], clear = false, scene: firstScene = 0, paused: startPaused = false } = {}) {
  const gl = canvas.getContext('webgl', { antialias: false, alpha: true, premultipliedAlpha: true, powerPreference: 'low-power' });
  if (!gl) return null;
  const program = gl.createProgram();
  gl.attachShader(program, compile(gl, gl.VERTEX_SHADER, VERTEX));
  gl.attachShader(program, compile(gl, gl.FRAGMENT_SHADER, FRAGMENT));
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error('programme WebGL refusé');
  gl.useProgram(program);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  const position = gl.getAttribLocation(program, 'p');
  gl.enableVertexAttribArray(position);
  gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);
  gl.uniform3fv(gl.getUniformLocation(program, 'uBand'), BANDS.flatMap(rgb));
  gl.uniform3fv(gl.getUniformLocation(program, 'uBack'), rgb(BACK));
  gl.uniform1f(gl.getUniformLocation(program, 'uCalm'), calm);
  gl.uniform1f(gl.getUniformLocation(program, 'uZoom'), zoom);
  gl.uniform2fv(gl.getUniformLocation(program, 'uShift'), shift);
  gl.uniform1f(gl.getUniformLocation(program, 'uClear'), clear ? 1 : 0);
  const uniforms = { res: gl.getUniformLocation(program, 'uRes'), time: gl.getUniformLocation(program, 'uTime'), scene: gl.getUniformLocation(program, 'uScene') };
  const started = performance.now();
  let scene = firstScene % SCENES;
  let from = scene;
  let changedAt = -Infinity;
  let frame = null;
  let paused = startPaused;
  let drawnAt = -Infinity;

  function draw(now) {
    if (!still && now - drawnAt < FRAME_MS - 1) {
      frame = requestAnimationFrame(draw);
      return;
    }
    drawnAt = now;
    const ratio = Math.min(window.devicePixelRatio, MAX_PIXEL_RATIO);
    const width = Math.round(canvas.clientWidth * ratio);
    const height = Math.round(canvas.clientHeight * ratio);
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
      gl.viewport(0, 0, width, height);
    }
    const progress = Math.min(1, (now - changedAt) / TRANSITION_MS);
    gl.uniform2f(uniforms.res, width, height);
    gl.uniform1f(uniforms.time, still ? 0 : (now - started) / 1000);
    gl.uniform1f(uniforms.scene, progress < 1 ? from + progress : scene);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    frame = still && progress >= 1 ? null : requestAnimationFrame(draw);
  }

  if (!paused) frame = requestAnimationFrame(draw);
  return {
    // Les scènes se suivent en boucle : le fondu part toujours de la précédente vers la suivante.
    show(index) {
      const next = index % SCENES;
      if (next === scene) return;
      from = (next + SCENES - 1) % SCENES;
      scene = next;
      changedAt = still ? -Infinity : performance.now();
      if (!paused) frame ??= requestAnimationFrame(draw);
    },
    pause() {
      paused = true;
      cancelAnimationFrame(frame);
      frame = null;
    },
    resume() {
      if (!paused) return;
      paused = false;
      frame ??= requestAnimationFrame(draw);
    },
    stop() {
      cancelAnimationFrame(frame);
      gl.getExtension('WEBGL_lose_context')?.loseContext();
    },
  };
}
