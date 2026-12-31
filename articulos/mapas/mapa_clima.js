/* Interactive maps by period of clima_luces.qmd: night lights, flooded ground and change of the light.
   Draws every .mapa-clima element from the JSON inside it, with the pixels of the page's .clima-pixeles block
   (both written by mapas/mapa_clima.py). Safe to load more than once on a page.

   Each map has three layers: a canvas with the data and the boundaries, an SVG with the units, which takes the
   pointer and outlines the unit under it, and a canvas with the names. Coordinates are map units: one light pixel of
   longitude (see mapa_clima.py). */
(function () {
  "use strict";
  if (window.MapaClima) { window.MapaClima.iniciarTodos(); return; }

  const SVG_NS = "http://www.w3.org/2000/svg";

  // ---- Colours, on a dark ground like the static map of the flood
  const FUERA = "#0e0e15", TIERRA = "#191924", RIO = "#24456f", AGUA = "#338ced", ORILLA = "#a9d0fa";
  const NUBE = "#474a59", SIN_DATO = "#454857", NEUTRO = "#777a88";
  const RAYA = "#5b5e6e", LINEA = "rgba(134,141,160,0.55)", LINEA_GRUPO = "rgba(190,197,212,0.75)", FUNDA = "rgba(14,14,21,0.55)";
  const RAMPA_LUZ = ["#4a3a14", "#8a6208", "#c98f00", "#f2c230", "#ffe9a8", "#ffffff"];
  const RAMPA_CAMBIO = ["#ffa262", "#ee7a3a", "#b0603c", NEUTRO, "#2f8f80", "#27b7a0", "#6fe6d0"];  // -100 % ... +100 %
  const RAMPA_AGUA = ["#1f2a3f", "#1b4f8f", "#2f86e4", "#8cc0f6", "#e6f1fe"];
  const MAX_AGUA = 60;        // % of a unit under water at the end of RAMPA_AGUA (square-root scale)
  const MIN_VISTO = 50;       // a unit's flood is not coloured if less than this % of its ground was seen
  const RAYAS = 4.5;          // side of a flood cell on screen, in pixels, from which the water over light goes in stripes

  const rgb = h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16));
  const mezclar = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);
  function rampa(colores, t) {
    const x = Math.max(0, Math.min(1, t)) * (colores.length - 1), i = Math.min(colores.length - 2, Math.floor(x));
    return mezclar(rgb(colores[i]), rgb(colores[i + 1]), x - i);
  }
  const css = c => "rgb(" + c.map(Math.round).join(",") + ")";
  const abgr = (c, a = 1) => ((Math.round(a * 255) << 24) | (Math.round(c[2]) << 16) | (Math.round(c[1]) << 8) | Math.round(c[0])) >>> 0;
  // Colour b over the opaque colour a (both as abgr), with opacity t
  function sobre(a, b, t) {
    const canal = m => ((a >>> m) & 255) * (1 - t) + ((b >>> m) & 255) * t;
    return (0xff000000 | (canal(16) << 16) | (canal(8) << 8) | canal(0)) >>> 0;
  }
  const gradiente = colores => "linear-gradient(to right," + colores.join(",") + ")";

  // ---- Helpers. Elements are built with textContent / setAttribute only: names come from data files.
  function crear(tag, attrs, padre, texto, ns) {
    const e = ns ? document.createElementNS(ns, tag) : document.createElement(tag);
    Object.entries(attrs || {}).forEach(([k, v]) => e.setAttribute(k, v));
    if (texto != null) e.textContent = texto;
    if (padre) padre.appendChild(e);
    return e;
  }
  const svg = (tag, attrs, padre) => crear(tag, attrs, padre, null, SVG_NS);
  const vaciar = e => { while (e.firstChild) e.removeChild(e.firstChild); };
  const acotar = (x, a, b) => Math.max(a, Math.min(b, x));
  // 1234.5 -> "1.234,5", as in the rest of the document
  function num(x, d = 0) {
    const [entero, decimal] = Math.abs(x).toFixed(d).split(".");
    const cero = !/[1-9]/.test(entero + (decimal || ""));
    return (x < 0 && !cero ? "−" : "") + entero.replace(/\B(?=(\d{3})+$)/g, ".") + (decimal ? "," + decimal : "");
  }
  const conSigno = (x, d = 0) => (x > 0 && num(x, d) !== num(0, d) ? "+" : "") + num(x, d);
  const km2 = x => num(x, x > 0 && x < 10 ? (x < 1 ? 2 : 1) : 0) + " km²";
  const conLuz = per => per.corto + (per.hasta ? ", luz hasta el " + per.hasta : "");   // a period whose last nights are missing

  async function desempacar(texto) {
    const s = atob(texto), b = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i);
    const flujo = new Blob([b]).stream().pipeThrough(new DecompressionStream("gzip"));
    return new Uint8Array(await new Response(flujo).arrayBuffer());
  }

  // ---------------------------------------------------------------- the pixels of the page
  // Cells of a mask (bits, by rows) inside each block of 2, 4 and 8 cells of side, to draw it from afar
  function resumir(bits, filas, cols) {
    const paso = (cols + 7) >> 3, niveles = [null];
    for (let l = 1; l <= 3; l++) {
      const ancho = Math.ceil(cols / (1 << l));
      niveles.push({ ancho, celdas: new Uint8Array(ancho * Math.ceil(filas / (1 << l))) });
    }
    for (let i = 0; i < filas; i++) {
      for (let b = 0; b < paso; b++) {
        const v = bits[i * paso + b];
        if (!v) continue;
        for (let k = 0; k < 8; k++) {
          if (!(v & (128 >> k))) continue;
          const j = b * 8 + k;
          for (let l = 1; l <= 3; l++) niveles[l].celdas[(i >> l) * niveles[l].ancho + (j >> l)]++;
        }
      }
    }
    return { bits, paso, niveles };
  }

  async function abrirPixeles(elemento) {
    const d = JSON.parse(elemento.textContent), F = d.filas, C = d.columnas;
    const [saltos, normal, luz, cambio, agua] = await Promise.all(
      [d.posicion, d.normal, d.luz, d.cambio, d.agua].map(desempacar));
    const n = normal.length, delta = new Int32Array(saltos.buffer);
    // The lit pixel of each cell (its index + 1; 0 = none). From afar, a block shows its brightest pixel
    const indices = [0, 1, 2].map(l => ({ ancho: Math.ceil(C / (1 << l)), celdas: null }));
    indices.forEach((v, l) => { v.celdas = new Int32Array(v.ancho * Math.ceil(F / (1 << l))); });
    for (let i = 0, p = 0; i < n; i++) {
      p += delta[i];
      const fila = (p / C) | 0, col = p % C;
      indices.forEach((v, l) => {
        const c = (fila >> l) * v.ancho + (col >> l);
        if (!v.celdas[c] || normal[i] > normal[v.celdas[c] - 1]) v.celdas[c] = i + 1;
      });
    }
    const guardadas = {};
    return {
      filas: F, columnas: C, n, normal, luz, cambio, indices, niveles: d.niveles, luzMin: d.luz_min, luzMax: d.luz_max,
      rio: resumir(agua, 2 * F, 2 * C),
      crecida(p) {  // unpacked the first time a period is asked for
        guardadas[p] = guardadas[p] || Promise.all([d.inundado[p], d.nubes[p]].map(desempacar)).then(([bits, nubes]) =>
          Object.assign(resumir(bits, 2 * F, 2 * C), { nubes, pasoNubes: (Math.ceil(C / 2) + 7) >> 3 }));
        return guardadas[p];
      }
    };
  }

  // ---------------------------------------------------------------- one map
  async function crearMapa(raiz) {
    raiz.setAttribute("data-listo", "1");
    const datos = JSON.parse(raiz.querySelector("script.clima-datos").textContent);
    const D = datos.valores, nombres = datos.nombres, padres = datos.padres, n = nombres.length;
    const [uno, varios] = datos.unidad, asp = datos.aspecto, [mx0, my0, mx1, my1] = datos.marco;
    const W = mx1 - mx0, H = my1 - my0;                              // the first view, in map units
    const e = Object.assign({}, datos.inicial);                      // what is shown: periodo, agua, luz, cambio, agregar
    // The web article (data-dano) shows the light lost, as economic damage: 100 - light. It leaves the layer of light out
    const enDano = raiz.hasAttribute("data-dano"), DANO = "Daño económico (reducción de luces)";
    const conMenos = v => v < 0 ? conSigno(v) : num(v);
    if (enDano) e.luz = false;
    let px = null, crecida = null, z = { k: 1, x: 0, y: 0 }, actual = -1, elegido = -1, arrastre = null, pedido = 0, tween = 0;

    // ---- Controls
    const barra = crear("div", { "class": "clima-controles" }, raiz);
    const selPeriodo = crear("select", null, crear("label", { "class": "clima-campo" }, barra, "Período "));
    datos.periodos.forEach((p, k) => crear("option", { value: k }, selPeriodo, p.nombre));
    selPeriodo.value = e.periodo;
    const selIr = crear("select", { "class": "clima-ir", "aria-label": "Ir a un " + uno }, barra);
    crear("option", { value: "" }, selIr, "Ir a un " + uno + "…");
    datos.grupos.forEach(g => {
      const caja = crear("optgroup", { label: g[0] }, selIr);
      g[1].forEach(i => crear("option", { value: i }, caja, nombres[i]));
    });
    const capas = crear("fieldset", { "class": "clima-capas" }, barra);
    crear("legend", null, capas, "Mostrar");
    function casilla(padre, clave, texto) {
      const lab = crear("label", null, padre), c = crear("input", { type: "checkbox" }, lab);
      lab.appendChild(document.createTextNode(texto));
      c.checked = e[clave];
      c.addEventListener("change", () => { e[clave] = c.checked; actualizar(); });
    }
    casilla(capas, "agua", "Suelo inundado");
    if (!enDano) casilla(capas, "luz", "Luz");
    casilla(capas, "cambio", enDano ? DANO : "Diferencia con la luz esperada");
    casilla(crear("div", { "class": "clima-capas clima-agregar" }, barra), "agregar", "Agregar por " + uno);

    const leyenda = crear("div", { "class": "clima-leyenda" }, raiz);

    // ---- Map
    const marco = crear("div", { "class": "clima-marco" }, raiz);
    marco.style.aspectRatio = W + " / " + H;
    marco.style.maxWidth = "calc(88vh * " + (W / H).toFixed(4) + ")";
    const lienzo = crear("canvas", { "class": "clima-pix", "aria-hidden": "true" }, marco), ctx = lienzo.getContext("2d");
    const dibujo = svg("svg", { viewBox: "0 0 " + W + " " + H, "class": "clima-svg", role: "img", "aria-label": enDano ? datos.titulo.replace("luz nocturna, suelo inundado y diferencia con la luz esperada", "daño económico (reducción de luces) y suelo inundado") : datos.titulo }, marco);
    const vista = svg("g", null, dibujo), capaUnidades = svg("g", null, vista);
    const nombresLienzo = crear("canvas", { "class": "clima-nombres", "aria-hidden": "true" }, marco), ctxN = nombresLienzo.getContext("2d");
    const cajaZoom = crear("div", { "class": "clima-zoom", role: "group", "aria-label": "Zoom" }, marco);
    const bMas = crear("button", { type: "button", title: "Acercar", "aria-label": "Acercar" }, cajaZoom, "+");
    const bMenos = crear("button", { type: "button", title: "Alejar", "aria-label": "Alejar" }, cajaZoom, "−");
    const bInicio = crear("button", { type: "button", title: "Volver a la vista inicial" }, cajaZoom, "Vista inicial");
    const escala = crear("div", null, crear("div", { "class": "clima-escala", "aria-hidden": "true" }, marco));
    const aviso = crear("div", { "class": "clima-aviso", role: "status" }, marco, "Cargando…");
    const tip = crear("div", { "class": "clima-tooltip", role: "tooltip", hidden: "" }, marco);
    // Notes under the map: only in the report. The article leaves just the table and the source
    const estado = enDano ? null : crear("p", { "class": "clima-nota", "aria-live": "polite" }, raiz);
    const tactil = window.matchMedia("(hover: none)").matches;
    if (!enDano) crear("p", { "class": "clima-nota" }, raiz, (tactil ? "Toque un " + uno + " para ver sus datos. El mapa se acerca con dos dedos o con los botones, y se mueve arrastrando." :
      "Pase el cursor sobre un " + uno + " para ver sus datos. Un clic acerca el mapa a ese " + uno +
      "; también se puede acercar con los botones o con Ctrl + rueda, y mover arrastrando.") +
      " De cerca, el agua que cubre luces va a rayas." + (datos.ayuda ? " " + datos.ayuda : ""));

    // ---- Boundaries. Arcs arrive as integers: the first point absolute, then differences
    const geo = datos.geometria;
    const arcos = geo.arcos.map(a => {
      const pts = [];
      for (let i = 0, x = 0, y = 0; i < a.length; i += 2) {
        x += a[i]; y += a[i + 1];
        pts.push([x / geo.precision - mx0, y / geo.precision - my0]);
      }
      return pts;
    });
    const trazo = pts => "M" + pts.map(q => q[0].toFixed(2) + "," + q[1].toFixed(2)).join("L");
    const anillo = (ids, de) => [].concat(...ids.map((id, k) => {
      const a = id >= 0 ? de[id] : de[~id].slice().reverse();
      return k ? a.slice(1) : a;
    }));
    const cajas = [], caminos = geo.poligonos.map((polys, i) => {
      const anillos = [].concat(...polys.map(p => p.map(ids => anillo(ids, arcos))));
      const c = [Infinity, Infinity, -Infinity, -Infinity];
      anillos.forEach(r => r.forEach(q => {
        c[0] = Math.min(c[0], q[0]); c[1] = Math.min(c[1], q[1]); c[2] = Math.max(c[2], q[0]); c[3] = Math.max(c[3], q[1]);
      }));
      cajas.push(c);
      return svg("path", { "class": "clima-unidad", d: anillos.map(r => trazo(r) + "Z").join(""), "data-i": i }, capaUnidades);
    });
    const resalte = svg("path", { "class": "clima-resalte", visibility: "hidden" }, vista);
    const L = cajas.reduce((a, c) => [Math.min(a[0], c[0]), Math.min(a[1], c[1]), Math.max(a[2], c[2]), Math.max(a[3], c[3])], [0, 0, W, H]);
    const K_MIN = Math.min(1, W / (L[2] - L[0]), H / (L[3] - L[1])), K_MAX = datos.zoom_max;
    // What is drawn: the same boundaries without the points closer than 0.4 screen pixels, which would only slow it down
    const detalles = {};
    function contornos() {
      const nivel = Math.ceil(Math.log2(porUnidad() * z.k));
      if (detalles[nivel]) return detalles[nivel];
      const minimo = Math.pow(0.4 / Math.pow(2, nivel), 2);
      const ralos = arcos.map(a => {
        let u = a[0];
        return a.filter((q, i) => {
          if (i && i < a.length - 1 && Math.pow(q[0] - u[0], 2) + Math.pow(q[1] - u[1], 2) < minimo) return false;
          u = q;
          return true;
        });
      });
      const seguir = (camino, pts) => pts.forEach((q, i) => i ? camino.lineTo(q[0], q[1]) : camino.moveTo(q[0], q[1]));
      const c = { unidades: geo.poligonos.map(polys => {
        const camino = new Path2D();
        polys.forEach(p => p.forEach(ids => { seguir(camino, anillo(ids, ralos)); camino.closePath(); }));
        return camino;
      }) };
      Object.keys(geo.lineas).forEach(k => { c[k] = new Path2D(); geo.lineas[k].forEach(a => seguir(c[k], ralos[a])); });
      return detalles[nivel] = c;
    }

    // ---- Colours of the pixels and of the units in the present state
    const colorCambio = c => rampa(RAMPA_CAMBIO, (c + 100) / 200);
    let color = null;
    const capaAgua = () => e.agua && !e.agregar;
    function colorearPixeles() {
      if (!color) color = new Uint32Array(px.n);
      color.fill(0);
      if (e.agregar || !(e.luz || e.cambio)) return;
      const p = e.periodo, hay = datos.periodos[p].luz, M = px.niveles;
      const luz = px.luz.subarray(p * px.n, (p + 1) * px.n), cambio = px.cambio.subarray(p * px.n, (p + 1) * px.n);
      const tLuz = Array.from({ length: M + 1 }, (_, v) => v ? abgr(rampa(RAMPA_LUZ, (v - 1) / (M - 1))) : abgr(rgb(SIN_DATO)));
      // With both layers on, the hue is the change and the brightness, the normal light
      const tono = Array.from({ length: 204 }, (_, v) => v < 3 ? rgb(NEUTRO) : colorCambio(v - 103));
      const tCambio = tono.map(c => Array.from({ length: M + 1 }, (_, v) =>
        abgr(e.luz ? mezclar(rgb(TIERRA), c, 0.3 + 0.7 * Math.max(0, v - 1) / (M - 1)) : c)));
      for (let i = 0; i < px.n; i++) {
        if (!hay) color[i] = e.luz || cambio[i] ? tLuz[0] : 0;
        else if (!e.cambio) color[i] = tLuz[luz[i]];
        else if (cambio[i] === 1) color[i] = tLuz[0];
        else if (cambio[i] === 0) color[i] = !e.luz ? 0 : luz[i] ? tCambio[2][px.normal[i]] : tLuz[0];
        else color[i] = tCambio[cambio[i]][px.normal[i]];
      }
    }
    const [n0, n1] = datos.niveles.map(Math.log);
    const tNivel = v => (Math.log(Math.max(v, 1e-9)) - n0) / (n1 - n0);
    function colorDe(i) {                                            // null: not seen, in stripes
      const p = e.periodo, v = D.luz[p][i];
      if (e.cambio || e.luz) {
        if (v == null) return null;
        if (!e.cambio) return css(rampa(RAMPA_LUZ, tNivel(D.nivel[p][i])));
        const c = D.firme[p][i] ? colorCambio(acotar(v - 100, -100, 100)) : rgb(NEUTRO);
        return css(e.luz ? mezclar(rgb(TIERRA), c, 0.3 + 0.7 * acotar(tNivel(datos.nivel_normal[i]), 0, 1)) : c);
      }
      if (!e.agua) return TIERRA;
      return D.visto[p][i] != null && D.visto[p][i] < MIN_VISTO ? null : css(rampa(RAMPA_AGUA, Math.sqrt(D.pct[p][i] / MAX_AGUA)));
    }
    const colorearUnidades = () => { rellenos = nombres.map((_, i) => colorDe(i)); };
    let rellenos = [];
    const trama = (() => {                                           // the stripes, on a tile of 24 pixels drawn at 6
      const c = document.createElement("canvas"), x = c.getContext("2d");
      c.width = c.height = 24;
      x.fillStyle = TIERRA; x.fillRect(0, 0, 24, 24);
      x.strokeStyle = RAYA; x.lineWidth = 4.8;
      [-24, 0, 24].forEach(d => { x.moveTo(d - 6, 30); x.lineTo(d + 30, -6); });
      x.stroke();
      return ctx.createPattern(c, "repeat");
    })();
    // By unit, with another layer in the fill, the flooded ground goes as circles: area = km²
    const conCirculos = () => e.agregar && e.agua && (e.luz || e.cambio);
    const radio = v => 26 * Math.sqrt(v / datos.km2_max);            // on screen, in pixels, the same at any zoom

    // ---- Drawing
    const porUnidad = () => marco.clientWidth / W;                   // screen pixels per map unit, at zoom 1
    let imagen = null, lienzoPx = document.createElement("canvas"), ctxPx = lienzoPx.getContext("2d");
    function pintar(rapido) {
      const cw = marco.clientWidth, ch = marco.clientHeight;
      if (!cw || !px) return;
      const dpr = rapido ? 1 : Math.min(3, Math.max(2, window.devicePixelRatio || 1));
      const w = Math.round(cw * dpr), h = Math.round(ch * dpr), s = porUnidad() * z.k * dpr;   // s: canvas pixels per map unit
      if (lienzo.width !== w || lienzo.height !== h) { lienzo.width = w; lienzo.height = h; }
      const ox = z.x * porUnidad() * dpr, oy = z.y * porUnidad() * dpr, c = contornos();
      const enPantalla = () => ctx.setTransform(1, 0, 0, 1, 0, 0), enMapa = () => ctx.setTransform(s, 0, 0, s, ox, oy);
      const linea = (camino, color, ancho) => { ctx.strokeStyle = color; ctx.lineWidth = ancho * dpr / s; ctx.stroke(camino); };
      enPantalla();
      ctx.fillStyle = FUERA; ctx.fillRect(0, 0, w, h);
      enMapa();
      ctx.lineJoin = "round";
      trama.setTransform(new DOMMatrix().scale(dpr / (4 * s)));
      c.unidades.forEach((camino, i) => {
        const b = cajas[i];
        if (b[0] * z.k + z.x > W || b[2] * z.k + z.x < 0 || b[1] * z.k + z.y > H || b[3] * z.k + z.y < 0) return;   // out of sight
        ctx.fillStyle = e.agregar ? rellenos[i] || trama : TIERRA;
        ctx.fill(camino, "evenodd");
        if (!e.agregar) linea(camino, TIERRA, 1);                    // no gaps between units
      });
      if (!e.agregar) {
        if (!imagen || imagen.width !== w || imagen.height !== h) { imagen = ctxPx.createImageData(w, h); lienzoPx.width = w; lienzoPx.height = h; }
        rellenarImagen(new Uint32Array(imagen.data.buffer), w, h, s, ox, oy, dpr);
        ctxPx.putImageData(imagen, 0, 0);
        enPantalla();
        ctx.drawImage(lienzoPx, 0, 0);
        enMapa();
        linea(c.unidad, LINEA, 0.8);
        linea(c.grupo, FUNDA, 2.4);                                  // dark casing, for the bright city
        linea(c.grupo, LINEA_GRUPO, 0.9);
      } else {
        linea(c.unidad, FUERA, 0.7);
        linea(c.grupo, FUERA, 1.8);
      }
      linea(c.borde, LINEA_GRUPO, 0.9);
      if (!conCirculos()) return;
      enPantalla();
      ctx.fillStyle = "rgba(51,140,237,0.72)"; ctx.strokeStyle = "#e6f1fe"; ctx.lineWidth = 0.8 * dpr;
      const km = D.km2[e.periodo];
      nombres.map((_, i) => i).filter(i => km[i] > 0).sort((a, b) => km[b] - km[a]).forEach(i => {   // the small ones on top
        const [x, y] = datos.centros[i];
        ctx.beginPath();
        ctx.arc(ox + (x - mx0) * s, oy + (y - my0) * s, radio(km[i]) * dpr, 0, 7);
        ctx.fill(); ctx.stroke();
      });
    }
    // The coarsest summary whose blocks are not smaller than a canvas pixel
    const nivelPara = (lado, max) => { let l = 0; while (l < max && lado * (1 << l) < 0.95) l++; return l; };
    // Each canvas pixel: the light (or its change) and the water over it. From afar the water covers the light; from near,
    // lit cells under water go in stripes, so that both are seen, and the edge of the water is outlined
    function rellenarImagen(buf, w, h, s, ox, oy, dpr) {
      buf.fill(0);
      const lA = nivelPara(s / 2, 3), lL = nivelPara(s, 2), F2 = 2 * px.filas, C2 = 2 * px.columnas;
      const colA = new Int32Array(w), colL = new Int32Array(w), ladoX = new Int8Array(w);
      const celda = s / 2, cerca = capaAgua() && !lA && celda >= RAYAS * dpr, grosor = Math.min(1.1 * dpr, celda / 4);
      const lado = f => f * celda < grosor ? -1 : (1 - f) * celda < grosor ? 1 : 0;   // which edge of its cell is near
      for (let i = 0; i < w; i++) {
        const c = ((i + 0.5 - ox) / s + mx0) * 2;
        colA[i] = c >= 0 && c < C2 ? c | 0 : -1;
        colL[i] = colA[i] >> 1 >> lL;
        ladoX[i] = cerca ? lado(c - Math.floor(c)) : 0;
      }
      const max = 1 << (2 * lA);
      const parte = Array.from({ length: max + 1 }, (_, v) => v ? 0.3 + 0.7 * Math.sqrt(v / max) : 0);   // opacity of a block
      const [cAgua, cRio, cOrilla, cNube, cTierra] = [AGUA, RIO, ORILLA, NUBE, TIERRA].map(c => abgr(rgb(c)));
      const A = crecida, rio = px.rio, nA = lA && A.niveles[lA], nR = lA && rio.niveles[lA], idx = px.indices[lL];
      const verAgua = capaAgua(), verLuz = e.luz || e.cambio;
      // Stripes, still on the map while it moves: one way the ground not seen, the other way the water over light
      const trama = (cada, ancho) => { const m = Math.round(cada * dpr); return [m, Math.max(1, Math.round(ancho * dpr))]; };
      const paso = acotar(celda / dpr / 3, 4, 9);
      const [rN, gN] = trama(5, 0.9), [rA, gA] = trama(paso, paso / 2), modulo = (x, m) => ((x % m) + m) % m;
      const faseN = modulo(-Math.round(ox) - Math.round(oy), rN), faseA = modulo(Math.round(oy) - Math.round(ox) - h, rA) + h;
      const moja = (r, c) => r >= 0 && r < F2 && c >= 0 && c < C2 && (A.bits[r * A.paso + (c >> 3)] >> (7 - (c & 7))) & 1;
      for (let j = 0, o = 0; j < h; j++) {
        const f = ((j + 0.5 - oy) / s + my0) / asp * 2, fA = f | 0;
        if (f < 0 || f >= F2) { o += w; continue; }
        const ladoY = cerca ? lado(f - fA) : 0, filaL = (fA >> 1 >> lL) * idx.ancho;
        const bA = lA ? (fA >> lA) * nA.ancho : fA * A.paso, bR = lA ? (fA >> lA) * nR.ancho : fA * rio.paso;
        const bN = (fA >> 2) * A.pasoNubes;
        for (let i = 0; i < w; i++, o++) {
          const c = colA[i];
          if (c < 0) continue;
          const px1 = verLuz ? idx.celdas[filaL + colL[i]] : 0, luz = px1 ? color[px1 - 1] : 0;
          const v = !verAgua ? 0 : lA ? nA.celdas[bA + (c >> lA)] : (A.bits[bA + (c >> 3)] >> (7 - (c & 7))) & 1;
          let q = luz;
          if (v) {
            if (cerca && ((ladoX[i] && !moja(fA, c + ladoX[i])) || (ladoY && !moja(fA + ladoY, c)))) q = cOrilla;
            else if (!(cerca && luz) || (i - j + faseA) % rA < gA) q = sobre(luz || cTierra, cAgua, parte[v]);
          } else {
            const r = lA ? nR.celdas[bR + (c >> lA)] : (rio.bits[bR + (c >> 3)] >> (7 - (c & 7))) & 1;
            if (r && (verAgua || !luz)) q = sobre(luz || cTierra, cRio, parte[r]);
            else if (verAgua && (!luz || cerca) && (i + j + faseN) % rN < gN && (A.nubes[bN + (c >> 5)] >> (7 - ((c >> 2) & 7))) & 1) q = cNube;
          }
          if (q) buf[o] = q;
        }
      }
    }

    // ---- Names: those that fit at the present zoom without overlapping, most important first
    function rotular() {
      const cw = marco.clientWidth, ch = marco.clientHeight, dpr = window.devicePixelRatio || 1, s = porUnidad() * z.k;
      const w = Math.round(cw * dpr), h = Math.round(ch * dpr);
      if (nombresLienzo.width !== w || nombresLienzo.height !== h) { nombresLienzo.width = w; nombresLienzo.height = h; }
      ctxN.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctxN.clearRect(0, 0, cw, ch);
      ctxN.lineJoin = "round"; ctxN.textBaseline = "middle";
      const puestos = [[0, ch - 34, 110, ch], [cw - 200, 0, cw, 40]];         // room for the scale and the buttons
      const libre = c => c[0] >= 2 && c[2] <= cw - 2 && c[1] >= 2 && c[3] <= ch - 2 &&
        puestos.every(p => c[2] < p[0] || c[0] > p[2] || c[3] < p[1] || c[1] > p[3]);
      datos.rotulos.forEach(([x, y, texto, tipo, kMin, kMax, ancho]) => {
        if (z.k < kMin || z.k >= kMax) return;
        const X = ((x - mx0) * z.k + z.x) * porUnidad(), Y = ((y - my0) * z.k + z.y) * porUnidad();
        if (X < 0 || X > cw || Y < 0 || Y > ch) return;
        ctxN.font = (tipo === "grupo" ? "600 12px" : "11px") + " system-ui, -apple-system, 'Segoe UI', sans-serif";
        const t = ctxN.measureText(texto).width;
        if (ancho && t > ancho * s * 1.15) return;
        const lugares = tipo === "ciudad" ? [X + 6, X - 6 - t] : [X - t / 2];
        for (const x0 of lugares) {
          const caja = [x0 - 4, Y - 8, x0 + t + 4, Y + 8];
          if (!libre(caja)) continue;
          puestos.push(caja);
          ctxN.strokeStyle = "rgba(14,14,21,0.85)"; ctxN.lineWidth = 3.2; ctxN.strokeText(texto, x0, Y);
          ctxN.fillStyle = "#ffffff"; ctxN.fillText(texto, x0, Y);
          if (tipo === "ciudad") {
            ctxN.beginPath(); ctxN.arc(X, Y, 2.2, 0, 7); ctxN.lineWidth = 2; ctxN.stroke(); ctxN.fill();
          }
          break;
        }
      });
    }
    function medirEscala() {
      const porKm = porUnidad() * z.k / datos.km_por_unidad;
      const km = [500, 200, 100, 50, 20, 10, 5, 2, 1, 0.5, 0.2].find(v => v * porKm <= 90) || 0.1;
      escala.style.width = km * porKm + "px";
      escala.textContent = num(km, km < 1 ? 1 : 0) + " km";
    }

    // ---- View
    function dibujar(rapido) {
      const caben = [(L[2] - L[0]) * z.k, (L[3] - L[1]) * z.k];
      z.x = caben[0] <= W ? (W - caben[0]) / 2 - L[0] * z.k : acotar(z.x, W - L[2] * z.k, -L[0] * z.k);
      z.y = caben[1] <= H ? (H - caben[1]) / 2 - L[1] * z.k : acotar(z.y, H - L[3] * z.k, -L[1] * z.k);
      vista.setAttribute("transform", "translate(" + z.x + "," + z.y + ") scale(" + z.k + ")");
      const mueve = z.k > K_MIN * 1.001;
      raiz.classList.toggle("con-zoom", mueve);
      bMenos.disabled = !mueve;
      bMas.disabled = z.k >= K_MAX * 0.999;
      bInicio.disabled = Math.abs(z.k - 1) < 1e-6 && Math.abs(z.x) < 1e-6 && Math.abs(z.y) < 1e-6;
      pintar(rapido);
      rotular();
      medirEscala();
    }
    let reposo = 0;
    function mover() {                                               // while the view moves: one light drawing per frame
      if (!pedido) pedido = requestAnimationFrame(() => { pedido = 0; dibujar(true); });
      clearTimeout(reposo);
      reposo = setTimeout(() => dibujar(false), 140);
    }
    function irA(k, x, y) {                                          // x, y: the map point that goes to the centre
      const fin = { k: acotar(k, K_MIN, K_MAX) };
      const ini = { k: z.k, x: (W / 2 - z.x) / z.k, y: (H / 2 - z.y) / z.k }, t0 = performance.now();
      cancelAnimationFrame(tween);
      const poner = t => {
        z.k = ini.k * Math.pow(fin.k / ini.k, t);
        // the centre moves as fast as the scale, so that the two points stay in sight
        const u = Math.abs(fin.k - ini.k) < 1e-6 * ini.k ? t : (1 / ini.k - 1 / z.k) / (1 / ini.k - 1 / fin.k);
        z.x = W / 2 - (ini.x + (x - ini.x) * u) * z.k;
        z.y = H / 2 - (ini.y + (y - ini.y) * u) * z.k;
      };
      ocultar();
      return new Promise(listo => {
        const paso = ahora => {
          const t = Math.min(1, (ahora - t0) / 380), suave = t * t * (3 - 2 * t);
          poner(suave);
          dibujar(t < 1);
          if (t < 1) tween = requestAnimationFrame(paso); else listo();
        };
        if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) { poner(1); dibujar(false); listo(); }
        else tween = requestAnimationFrame(paso);
      });
    }
    function acercarA(i) {
      const c = cajas[i], k = 0.8 * Math.min(W / (c[2] - c[0]), H / (c[3] - c[1]));
      return irA(Math.max(Math.min(k, K_MAX), 1), (c[0] + c[2]) / 2, (c[1] + c[3]) / 2);
    }
    function zoomEn(f, X, Y) {                                       // X, Y: the point of the frame that stays still
      const k = acotar(z.k * f, K_MIN, K_MAX), r = k / z.k;
      z = { k, x: X - (X - z.x) * r, y: Y - (Y - z.y) * r };
      ocultar();
      mover();
    }
    const enMarco = ev => { const r = marco.getBoundingClientRect(); return [(ev.clientX - r.left) / porUnidad(), (ev.clientY - r.top) / porUnidad()]; };
    const centro = () => [(W / 2 - z.x) / z.k, (H / 2 - z.y) / z.k];
    bMas.addEventListener("click", () => irA(z.k * 1.8, ...centro()));
    bMenos.addEventListener("click", () => irA(z.k / 1.8, ...centro()));
    bInicio.addEventListener("click", () => { selIr.value = ""; elegido = -1; irA(1, W / 2, H / 2); });
    selIr.addEventListener("change", () => {
      if (selIr.value === "") return;
      const i = elegido = +selIr.value;
      acercarA(i).then(() => { const r = marco.getBoundingClientRect(); mostrar(i, r.left - 8, r.top - 8); });   // its data, in a corner
    });

    // ---- Tooltip: the values of a unit in the period shown, and the light and the flood in all of them
    function llenarTip(i) {
      const p = e.periodo, per = datos.periodos[p], luz = D.luz[p][i];
      const linea = (etiqueta, valor, resto) => {
        const l = crear("div", { "class": "tip-linea" }, tip, etiqueta + " ");
        if (valor) crear("strong", null, l, valor);
        if (resto) l.appendChild(document.createTextNode(resto));
      };
      vaciar(tip);
      crear("div", { "class": "tip-titulo" }, tip, nombres[i]);
      crear("div", { "class": "tip-sub" }, tip, padres[i] + " · " + conLuz(per));
      if (luz != null && enDano) linea("Reducción de luces:", conMenos(100 - luz) + " ± " + num(D.margen[p][i]) + " %",
        !D.firme[p][i] ? " (dentro del margen de error)" : luz > 100 ? " (más luz que la esperada)" : "");
      else if (luz != null) linea("Luz:", num(luz) + " ± " + num(D.margen[p][i]) + " %", " de la esperada");
      else linea("Luz:", null, per.luz ? "no se vio, por las nubes" : "sin imágenes todavía");
      if (D.pib && D.pib[p][i] != null) linea("PIB:", conSigno(D.pib[p][i], 1) + " %", " respecto del esperado");
      if (enDano && datos.contexto && datos.contexto[p][i] != null) linea("Todo el distrito:", conMenos(100 - datos.contexto[p][i]) + " %", " de reducción");
      else if (datos.contexto && datos.contexto[p][i] != null) linea("Todo el distrito:", num(datos.contexto[p][i]) + " %", " de su luz esperada");
      const visto = D.visto[p][i];
      if (visto == null) linea("Suelo inundado:", null, "terreno alto, el mapa no lo evalúa");
      else if (visto < 1) linea("Suelo inundado:", null, "no se vio");
      else linea("Suelo inundado:", km2(D.km2[p][i]), (D.km2[p][i] ? " (" + num(D.pct[p][i], D.pct[p][i] < 10 ? 1 : 0) + " % del " + uno + ")" : "") +
        (visto < 95 ? "; se vio el " + num(visto) + " % del terreno" : ""));
      const t = crear("table", { "class": "tip-tabla" }, tip), cab = crear("tr", null, crear("thead", null, t));
      ["Período", enDano ? "Reducción (%)" : "Luz (%)", "Inundado"].forEach(c => crear("th", { scope: "col" }, cab, c));
      const cuerpo = crear("tbody", null, t);
      datos.periodos.forEach((q, k) => {
        const tr = crear("tr", k === p ? { "class": "tip-actual" } : null, cuerpo), v = D.luz[k][i], s = D.visto[k][i], agua = D.km2[k][i];
        crear("th", { scope: "row" }, tr, q.corto);
        crear("td", null, tr, v == null ? "–" : enDano ? conMenos(100 - v) : num(v));
        crear("td", null, tr, s == null || s < (agua ? 1 : MIN_VISTO) ? "–" : km2(agua));   // no zero if little ground was seen
      });
    }
    function mostrar(i, x, y) {                                      // x, y: client coordinates to place it near
      if (i !== actual) {
        actual = i;
        llenarTip(i);
        resalte.setAttribute("d", caminos[i].getAttribute("d"));
        resalte.setAttribute("visibility", "visible");
      }
      tip.hidden = false;
      tip.style.left = tip.style.top = "0px";                        // measured where it has the map's whole width
      const r = marco.getBoundingClientRect(), w = tip.offsetWidth, h = tip.offsetHeight;
      const techo = 8 - r.top, piso = window.innerHeight - r.top - 8;   // window edges, in map coordinates
      let izq = x - r.left + 16, arr = y - r.top + 16;
      if (izq + w > r.width) izq = x - r.left - w - 16;
      if (arr + h > piso) arr = y - r.top - h - 16;
      if (arr < techo) arr = Math.max(techo, piso - h);
      tip.style.left = acotar(izq, 0, Math.max(0, r.width - w)) + "px";
      tip.style.top = arr + "px";
    }
    function ocultar() {
      tip.hidden = true;
      resalte.setAttribute("visibility", "hidden");
      actual = -1;
    }
    const indice = t => { const v = t && t.getAttribute ? t.getAttribute("data-i") : null; return v == null ? -1 : +v; };

    // ---- Pointer: hover shows a unit, a click goes to it, dragging moves the map, two fingers zoom it
    const dedos = new Map();                                         // the fingers on the map: id -> its place in the frame
    let pinza = null;                                                // with two of them, their distance and middle point
    function pellizcar() {
      const [a, b] = [...dedos.values()], d = Math.max(1e-6, Math.hypot(a[0] - b[0], a[1] - b[1])), c = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
      if (pinza) {                                                   // the map point between the fingers stays between them
        const k = acotar(z.k * d / pinza.d, K_MIN, K_MAX), r = k / z.k;
        z = { k, x: c[0] - (pinza.c[0] - z.x) * r, y: c[1] - (pinza.c[1] - z.y) * r };
        mover();
      }
      pinza = { d, c };
    }
    dibujo.addEventListener("pointermove", ev => {
      if (dedos.has(ev.pointerId)) {
        dedos.set(ev.pointerId, enMarco(ev));
        if (dedos.size > 1) { pellizcar(); return; }
      }
      if (arrastre) {
        if (ev.pointerId !== arrastre.id) return;
        const dx = ev.clientX - arrastre.x, dy = ev.clientY - arrastre.y;
        if (!arrastre.movido && Math.hypot(dx, dy) > 4 && raiz.classList.contains("con-zoom")) {
          arrastre.movido = true;
          dibujo.setPointerCapture(arrastre.id);
          raiz.classList.add("arrastrando");
          ocultar();
        }
        if (arrastre.movido) {
          z.x = arrastre.zx + dx / porUnidad();
          z.y = arrastre.zy + dy / porUnidad();
          mover();
        }
        return;
      }
      if (ev.pointerType === "touch") return;
      const i = indice(ev.target);
      if (i >= 0) mostrar(i, ev.clientX, ev.clientY); else ocultar();
    });
    dibujo.addEventListener("pointerleave", ev => { if (!arrastre && ev.pointerType === "mouse") ocultar(); });   // a finger always leaves
    dibujo.addEventListener("pointerdown", ev => {
      cancelAnimationFrame(tween);
      if (ev.button !== 0) return;
      if (ev.pointerType === "touch") dedos.set(ev.pointerId, enMarco(ev));
      if (dedos.size > 1) { arrastre = pinza = null; ocultar(); pellizcar(); return; }
      arrastre = { x: ev.clientX, y: ev.clientY, zx: z.x, zy: z.y, movido: false, id: ev.pointerId, i: indice(ev.target), tipo: ev.pointerType };
    });
    function soltar(ev) {
      dedos.delete(ev.pointerId);
      pinza = null;
      const a = arrastre;
      if (a && a.id !== ev.pointerId) return;
      arrastre = null;
      raiz.classList.remove("arrastrando");
      if (!a) return;
      if (a.movido) { if (dibujo.hasPointerCapture(a.id)) dibujo.releasePointerCapture(a.id); return; }
      if (ev.type !== "pointerup") return;
      if (a.tipo !== "mouse") {                                      // touch: a tap shows the unit, a tap elsewhere hides it
        if (a.i >= 0) mostrar(a.i, ev.clientX, ev.clientY); else ocultar();
      } else if (a.i >= 0) {                                         // a second click on the same unit goes closer
        if (a.i !== elegido) { elegido = a.i; selIr.value = a.i; acercarA(a.i); }
        else { const [X, Y] = enMarco(ev); irA(z.k * 2, (X - z.x) / z.k, (Y - z.y) / z.k); }
      }
    }
    document.addEventListener("pointerdown", ev => { if (!marco.contains(ev.target)) ocultar(); });
    dibujo.addEventListener("pointerup", soltar);
    dibujo.addEventListener("pointercancel", soltar);
    marco.addEventListener("wheel", ev => {
      if (!(ev.ctrlKey || ev.metaKey)) return;                       // plain scrolling keeps scrolling the page
      ev.preventDefault();
      cancelAnimationFrame(tween);
      zoomEn(Math.exp(-ev.deltaY * (ev.deltaMode ? 0.05 : 0.0025)), ...enMarco(ev));
    }, { passive: false });

    // ---- Legend of the layers shown
    function escribirLeyenda() {
      vaciar(leyenda);
      const caja = titulo => {                                       // one row per layer: its title and its colours
        const c = crear("div", { "class": "ley-caja" }, leyenda);
        crear("span", { "class": "ley-titulo" }, c, titulo);
        return c;
      };
      const muestra = (padre, texto, fondo, clase) => {
        const m = crear("span", { "class": "ley-item" }, padre);
        crear("span", { "class": "ley-muestra " + (clase || "") }, m).style.background = fondo;
        m.appendChild(document.createTextNode(texto));
      };
      const barraColor = (padre, fondo, marcas) => {                 // marcas: [position 0-1, text]
        const b = crear("div", { "class": "ley-barra" }, padre);
        crear("div", { "class": "ley-color" }, b).style.background = fondo;
        const m = crear("div", { "class": "ley-marcas" }, b);
        marcas.forEach(([t, texto]) => { crear("span", null, m, texto).style.left = 100 * t + "%"; });
      };
      const rayas = "repeating-linear-gradient(135deg," + TIERRA + " 0 3px," + RAYA + " 3px 4.2px)";
      const hayLuz = datos.periodos[e.periodo].luz;
      if (e.agua) {
        if (!e.agregar) {
          const c = caja("Agua");
          muestra(c, "Suelo inundado", AGUA); muestra(c, "Río o laguna habitual", RIO); muestra(c, "Suelo no visto", rayas);
        } else if (conCirculos()) {
          const c = caja("Suelo inundado, km²");
          datos.km2_leyenda.forEach(v => {
            const m = crear("span", { "class": "ley-item" }, c), q = crear("span", { "class": "ley-circulo" }, m);
            q.style.width = q.style.height = 2 * radio(v) + "px";
            m.appendChild(document.createTextNode(num(v, v < 1 ? 1 : 0)));
          });
        } else {
          const c = caja("Suelo inundado, % del " + uno);
          barraColor(c, gradiente(RAMPA_AGUA), [0, 5, 20, MAX_AGUA].map(v => [Math.sqrt(v / MAX_AGUA), num(v) + (v === MAX_AGUA ? " o más" : "")]));
          muestra(c, "Se vio menos de la mitad", rayas);
        }
      }
      if (e.luz && !e.cambio) {
        const c = caja((e.agregar ? "Luz media por " + uno : "Luz") + ", nW·cm⁻²·sr⁻¹");
        const [a, b] = e.agregar ? datos.niveles : [px.luzMin, px.luzMax];
        barraColor(c, gradiente(RAMPA_LUZ), datos[e.agregar ? "niveles_marcas" : "luz_marcas"].map(v =>
          [Math.log(v / a) / Math.log(b / a), num(v, v < 0.1 ? 2 : v < 1 ? 1 : 0)]));
        muestra(c, hayLuz ? "Luz no vista (nubes)" : "Sin imágenes todavía", e.agregar ? rayas : SIN_DATO);
      }
      if (e.cambio) {
        const c = caja(enDano ? DANO + ", %\n(negativo: más luz que la esperada)" : "Diferencia con la luz esperada, %" + (e.luz ? "\n(más brillo: más luz normal)" : ""));
        barraColor(c, gradiente(enDano ? RAMPA_CAMBIO.slice().reverse() : RAMPA_CAMBIO),
          [-100, -50, 0, 50, 100].map(v => [(v + 100) / 200, enDano ? conMenos(v) : conSigno(v)]));
        muestra(c, "Dentro del margen de error", NEUTRO);
        muestra(c, hayLuz ? "Luz no vista (nubes)" : "Sin imágenes todavía", e.agregar ? rayas : SIN_DATO);
      }
      if (!(e.agua || e.luz || e.cambio)) crear("div", { "class": "ley-titulo" }, leyenda, "Marque al menos una capa para ver los datos.");
    }

    // ---- Table view: the units in the period shown, sorted by any column
    const detalle = crear("details", { "class": "clima-tabla" }, raiz), resumen = crear("summary", null, detalle);
    const cajaTabla = crear("div", { "class": "clima-tabla-scroll" }, detalle);
    const mayus = s => s[0].toUpperCase() + s.slice(1);
    const columnas = [[mayus(uno), i => nombres[i]], [datos.padre, i => padres[i]],
      enDano ? [DANO + ", %", (i, p) => D.luz[p][i] == null ? null : 100 - D.luz[p][i], conMenos] : ["Luz, % de la esperada", (i, p) => D.luz[p][i], v => num(v)], ["± (puntos)", (i, p) => D.margen[p][i], v => num(v)]];
    if (D.pib) columnas.push(["PIB, % respecto del esperado", (i, p) => D.pib[p][i], v => conSigno(v, 1)]);
    columnas.push(["Suelo inundado, km²", (i, p) => D.visto[p][i] ? D.km2[p][i] : null, v => num(v, 2)],
      ["% del " + uno, (i, p) => D.visto[p][i] ? D.pct[p][i] : null, v => num(v, 1)], ["Terreno visto, %", (i, p) => D.visto[p][i], v => num(v)]);
    let orden = [0, 1];
    function escribirTabla() {
      const per = datos.periodos[e.periodo];
      resumen.textContent = "Vista de tabla (" + num(n) + " " + varios + ", " + conLuz(per) + ")";
      if (!detalle.open) return;
      vaciar(cajaTabla);
      const t = crear("table", null, cajaTabla), cab = crear("tr", null, crear("thead", null, t)), cuerpo = crear("tbody", null, t);
      columnas.forEach(([titulo], c) => {
        const th = crear("th", { scope: "col", "aria-sort": orden[0] === c ? (orden[1] > 0 ? "ascending" : "descending") : "none" }, cab);
        const b = crear("button", { type: "button", title: "Ordenar por esta columna" }, th, titulo + (orden[0] === c ? (orden[1] > 0 ? " ▲" : " ▼") : ""));
        b.addEventListener("click", () => { orden = [c, orden[0] === c ? -orden[1] : c < 2 || c === 2 && !enDano ? 1 : -1]; escribirTabla(); cajaTabla.querySelectorAll("th button")[c].focus(); });
      });
      const valor = columnas[orden[0]][1], filas = nombres.map((_, i) => i);
      filas.sort((a, b) => {
        const x = valor(a, e.periodo), y = valor(b, e.periodo);
        if (x == null || y == null) return (x == null) - (y == null) || a - b;      // without a value: always last
        return orden[1] * (typeof x === "string" ? x.localeCompare(y, "es") : x - y) || a - b;
      });
      filas.forEach(i => {
        const tr = crear("tr", null, cuerpo);
        columnas.forEach(([, f, formato]) => {
          const v = f(i, e.periodo);
          crear("td", formato ? { "class": "num" } : null, tr, v == null ? "–" : formato ? formato(v) : v);
        });
      });
    }
    detalle.addEventListener("toggle", escribirTabla);

    // ---- Any change of the controls
    let turno = 0;
    async function actualizar() {
      const mio = ++turno, nueva = await px.crecida(e.periodo);
      if (mio !== turno) return;                                     // the period changed again meanwhile
      crecida = nueva;
      ocultar();
      colorearPixeles();
      colorearUnidades();
      escribirLeyenda();
      if (estado) estado.textContent = datos.periodos[e.periodo].nota;
      escribirTabla();
      dibujar(false);
    }
    selPeriodo.addEventListener("change", () => { e.periodo = +selPeriodo.value; actualizar(); });

    if (typeof DecompressionStream === "undefined") {
      aviso.textContent = "Este mapa necesita una versión más nueva del navegador.";
      return;
    }
    px = await pixelesDe(datos.pixeles);
    await actualizar();
    aviso.remove();
    new ResizeObserver(() => { if (marco.clientWidth) mover(); }).observe(marco);
  }

  const abiertos = {};
  const pixelesDe = id => abiertos[id] || (abiertos[id] = abrirPixeles(document.getElementById(id)));
  function iniciarTodos() {
    document.querySelectorAll(".mapa-clima:not([data-listo])").forEach(raiz => {
      crearMapa(raiz).catch(err => {
        console.error(err);
        const aviso = raiz.querySelector(".clima-aviso");
        if (aviso) aviso.textContent = "No se pudo dibujar el mapa.";
      });
    });
  }
  window.MapaClima = { iniciarTodos };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", iniciarTodos);
  iniciarTodos();
})();
