const frameInterval = 1000 / 24;
const receiveSeconds = 1.6;
const idleSeconds = 2;
const samplesPerSymbol = 32;
const symbolsPerByte = 8;
const theme = getComputedStyle(document.documentElement);
const tones = [
  { step: -Math.PI / samplesPerSymbol, color: theme.getPropertyValue("--trace-rose").trim() },
  { step: Math.PI / samplesPerSymbol, color: theme.getPropertyValue("--trace-teal").trim() },
];
const noiseInk = theme.getPropertyValue("--noise-ink").trim();
const powerGlyphs = ["·", "⠐", "⠒", "⠶", "⣤", "⣶", "⣿"];

// Unicode Braille stores three left dots, three right dots, then the bottom pair.
const dotBits = [
  [0x01, 0x08],
  [0x02, 0x10],
  [0x04, 0x20],
  [0x40, 0x80],
];

const today = new Date();
const year = String(today.getFullYear()).padStart(4, "0");
const month = String(today.getMonth() + 1).padStart(2, "0");
const day = String(today.getDate()).padStart(2, "0");
const packet = receiveWithEcho(encodeFsk(`tehachapi-hams ${year}-${month}-${day}`));
const samplesPerSecond = packet.length / receiveSeconds;
const idleSymbols = Math.round(idleSeconds * samplesPerSecond / samplesPerSymbol);
const signal = packet.concat(receiverNoise(idleSymbols * samplesPerSymbol));
const symbolWindow = Array(samplesPerSymbol).fill(1);
const symbolReferences = tones.map(({ step }) => toneReference(step, symbolWindow));
const symbols = Array.from({ length: packet.length / samplesPerSymbol }, (_, symbol) => {
  const power = symbolReferences.map((reference) => measureTone(packet, symbol * samplesPerSymbol, reference));
  return Number(power[1] > power[0]);
});
const spectrogram = buildSpectrogram(signal);
const decodedMessage = decodeAscii(symbols);
const decoderText = document.querySelector(".decoder-text");
const receivedText = decoderText.querySelector(".decoder-received");
const decoderPattern = document.querySelector(".decoder-pattern");
decoderText.style.inlineSize = `${decodedMessage.length}ch`;
document.querySelector(".decoder-ascii").textContent = decodedMessage;

const plots = Array.from(document.querySelectorAll(".scope"), (scope) => {
  const canvas = scope.querySelector(".scope-trace");
  return {
    scope,
    canvas,
    context: canvas.getContext("2d"),
    cell: scope.querySelector(".scope-cell"),
    frame: scope.querySelector(".scope-frame"),
    guides: scope.querySelector(".scope-guides"),
    isSpectrogram: scope.classList.contains("scope--decoder"),
    columns: 0,
  };
});

const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
let frameId = null;
let previousFrame = null;
let elapsed = 0;
let lastPaintedSample = -1;

function encodeFsk(message) {
  const samples = [];
  let phase = 0;

  // Send each ASCII byte most significant bit first with continuous phase.
  for (const character of message) {
    const byte = character.charCodeAt(0);
    for (let bit = symbolsPerByte - 1; bit >= 0; bit -= 1) {
      const { step } = tones[(byte >> bit) & 1];
      for (let index = 0; index < samplesPerSymbol; index += 1) {
        samples.push({ i: Math.cos(phase), q: Math.sin(phase) });
        phase += step;
      }
    }
  }
  return samples;
}

function receiveWithEcho(samples) {
  const delay = Math.round(0.375 * samplesPerSymbol);
  const echoGain = 0.32;
  return samples.map(({ i, q }, index) => {
    // A delayed path adds a phase-shifted copy of the same signal.
    const echo = samples[index - delay];
    const gain = (0.85 + 0.15 * Math.cos(index / (2.2 * samplesPerSymbol))) / (1 + echoGain);
    return {
      i: gain * (i - echoGain * (echo?.q ?? 0)),
      q: gain * (q + echoGain * (echo?.i ?? 0)),
    };
  });
}

function receiverNoise(sampleCount) {
  let i = 0;
  let q = 0;
  return Array.from({ length: sampleCount }, () => {
    i = 0.82 * i + 0.2 * (Math.random() - 0.5);
    q = 0.82 * q + 0.2 * (Math.random() - 0.5);
    return { i, q };
  });
}

function toneReference(step, weights) {
  const scale = weights.reduce((sum, weight) => sum + weight, 0);
  return weights.map((weight, index) => ({
    i: weight * Math.cos(step * index) / scale,
    q: weight * Math.sin(step * index) / scale,
  }));
}

function measureTone(samples, offset, reference) {
  let iSum = 0;
  let qSum = 0;

  for (let index = 0; index < reference.length; index += 1) {
    const { i, q } = samples[offset + index];
    const tone = reference[index];
    iSum += i * tone.i + q * tone.q;
    qSum += q * tone.i - i * tone.q;
  }

  return iSum * iSum + qSum * qSum;
}

function buildSpectrogram(samples) {
  const binCount = 33;
  const bandEdge = Math.PI / samplesPerSymbol * 1.8;
  const windowLength = 2 * samplesPerSymbol;
  const weights = Array.from({ length: windowLength }, (_, index) =>
    (1 - Math.cos(2 * Math.PI * index / (windowLength - 1))) / 2);
  const filters = Array.from({ length: binCount }, (_, bin) =>
    toneReference(bandEdge * (1 - 2 * bin / (binCount - 1)), weights));

  // Carry the end of the idle signal across the loop boundary.
  const overlapped = samples.slice(-samplesPerSymbol).concat(samples);
  return Array.from({ length: samples.length / samplesPerSymbol }, (_, column) => {
    return filters.map((filter) => measureTone(overlapped, column * samplesPerSymbol, filter));
  });
}

function decodeAscii(symbols) {
  let message = "";
  for (let start = 0; start < symbols.length; start += symbolsPerByte) {
    let byte = 0;
    for (let offset = 0; offset < symbolsPerByte; offset += 1) {
      byte = (byte << 1) | symbols[start + offset];
    }
    message += String.fromCharCode(byte);
  }
  return message;
}

function markDot(plot, horizontal, vertical) {
  const x = Math.round(horizontal);
  const y = Math.round(vertical);
  const column = Math.floor(x / 2);
  const row = Math.floor(y / 4);
  plot.dots[row * plot.columns + column] |= dotBits[y % 4][x % 2];
}

function paintSpectrogram({ context, columns, signalRows, cellWidth, cellHeight }, receivedSymbols) {
  const cycleLength = spectrogram.length;
  const firstSymbol = ((receivedSymbols - columns) % cycleLength + cycleLength) % cycleLength;
  const lastBin = spectrogram[0].length - 1;
  const lastGlyph = powerGlyphs.length - 1;

  for (let row = 0; row < signalRows; row += 1) {
    const bin = Math.round(row * lastBin / Math.max(1, signalRows - 1));
    const y = (row + 0.5) * cellHeight;
    const toneInk = tones[Number(bin < lastBin / 2)].color;
    for (let column = 0; column < columns; column += 1) {
      const symbolIndex = (firstSymbol + column) % cycleLength;
      const idle = symbolIndex >= symbols.length;
      const power = spectrogram[symbolIndex][bin];
      const displayGain = idle ? 3.5 : 1;
      const strength = Math.sqrt(power) * (lastGlyph + 2) * displayGain;
      if (strength < 0.16) {
        continue;
      }

      const x = (column + 0.5) * cellWidth;
      const level = Math.min(lastGlyph, Math.floor(strength));
      const intensity = level === 0 ? 0.25 * strength : 0.3 + 0.7 * level / lastGlyph;
      context.fillStyle = idle ? noiseInk : toneInk;
      context.globalAlpha = (0.55 + 0.45 * column / columns) * intensity * (idle ? 0.78 : 1);
      context.fillText(powerGlyphs[level], x, y, cellWidth);
    }
  }
  context.globalAlpha = 1;
}

function paintIq(plot, receivedSamples) {
  const radius = Math.min(plot.columns * plot.cellWidth, plot.rows * plot.cellHeight) * 0.37;
  const radiusX = radius * 2 / plot.cellWidth;
  const radiusY = radius * 4 / plot.cellHeight;

  const stop = receivedSamples + signal.length;
  const start = stop - symbolsPerByte * samplesPerSymbol;
  let offset = start;
  while (offset < stop) {
    const symbolIndex = Math.floor(offset / samplesPerSymbol);
    const end = Math.min(stop, (symbolIndex + 1) * samplesPerSymbol);
    plot.dots.fill(0);
    for (let index = offset; index < end; index += 1) {
      const { i, q } = signal[index % signal.length];
      const x = plot.lastDotX / 2 + radiusX * i;
      const y = plot.lastDotY / 2 - radiusY * q;
      markDot(plot, x, y);
    }
    plot.context.globalAlpha = 0.18 + 0.82 * (end - start) / (stop - start);
    const tone = symbols[symbolIndex % spectrogram.length];
    paintBraille(plot, tones[tone]?.color ?? noiseInk);
    offset = end;
  }
  plot.context.globalAlpha = 1;
}

function scopeFrame({ frame, guides, columns, rows, isSpectrogram, signalRows }) {
  const edge = "─".repeat(columns);
  const sides = `│${" ".repeat(columns)}│`;
  frame.textContent = [
    `┌${edge}┐`,
    ...Array(rows).fill(sides),
    `└${edge}┘`,
  ].join("\n");

  if (isSpectrogram) {
    const grid = ("·" + " ".repeat(7)).repeat(Math.ceil(columns / 8)).slice(0, columns);
    guides.textContent = [
      ...Array(signalRows).fill(grid),
      edge,
    ].join("\n");
    return;
  }

  const centerColumn = Math.floor(columns / 2);
  const centerRow = Math.floor(rows / 2);
  const horizontal = "─".repeat(centerColumn) + "┼" + "─".repeat(columns - centerColumn - 1);
  const vertical = " ".repeat(centerColumn) + "│";
  const marks = Array.from({ length: columns }, (_, column) => {
    if (column === centerColumn) {
      return "│";
    }
    return (column - centerColumn) % 8 === 0 ? "·" : " ";
  }).join("");
  guides.textContent = Array.from({ length: rows }, (_, row) => {
    if (row === centerRow) {
      return horizontal;
    }
    return (row - centerRow) % 3 === 0 ? marks : vertical;
  }).join("\n");
}

function paintBraille({ context, dots, columns, cellWidth, cellHeight }, color) {
  context.fillStyle = color;
  for (let index = 0; index < dots.length; index += 1) {
    const bits = dots[index];
    if (!bits) {
      continue;
    }

    // Place each glyph independently so fallback fonts cannot shift the grid.
    const x = (index % columns + 0.5) * cellWidth;
    const y = (Math.floor(index / columns) + 0.5) * cellHeight;
    context.fillText(String.fromCharCode(0x2800 + bits), x, y, cellWidth);
  }
}

function paintScopes() {
  const receivedSamples = reducedMotion.matches
    ? packet.length
    : Math.floor(elapsed * samplesPerSecond) % signal.length;
  if (receivedSamples === lastPaintedSample) {
    return;
  }
  lastPaintedSample = receivedSamples;

  const receivedSymbols = Math.floor(receivedSamples / samplesPerSymbol);
  const receivedBytes = Math.min(decodedMessage.length, Math.floor(receivedSymbols / symbolsPerByte));
  const decoded = decodedMessage.slice(0, receivedBytes);
  if (receivedText.textContent !== decoded) {
    receivedText.textContent = decoded;
  }

  for (const plot of plots) {
    if (!plot.columns) {
      continue;
    }
    plot.context.clearRect(0, 0, plot.columns * plot.cellWidth, plot.signalRows * plot.cellHeight);
    if (plot.isSpectrogram) {
      paintSpectrogram(plot, receivedSymbols);
    } else {
      paintIq(plot, receivedSamples);
    }
  }
}

function sizeScopes() {
  const pixelRatio = Math.min(window.devicePixelRatio || 1, 2);
  for (const plot of plots) {
    const { clientWidth, clientHeight } = plot.scope;
    const { width: cellWidth, height: cellHeight } = plot.cell.getBoundingClientRect();
    if (!cellWidth || !cellHeight || !plot.context) {
      plot.columns = 0;
      continue;
    }

    const columns = Math.floor(clientWidth / cellWidth) - 2;
    const rows = Math.floor(clientHeight / cellHeight) - 2;
    if (columns < 1 || rows < 1) {
      plot.columns = 0;
      continue;
    }

    plot.columns = columns;
    plot.rows = rows;
    plot.signalRows = plot.isSpectrogram ? Math.max(1, rows - 2) : rows;
    plot.cellWidth = cellWidth;
    plot.cellHeight = cellHeight;
    if (plot.isSpectrogram) {
      decoderPattern.textContent = "░".repeat(columns);
    } else {
      plot.lastDotX = columns * 2 - 1;
      plot.lastDotY = rows * 4 - 1;
      plot.dots = new Uint8Array(columns * rows);
    }

    const frameX = (clientWidth - (columns + 2) * cellWidth) / 2;
    const frameY = (clientHeight - (rows + 2) * cellHeight) / 2;
    plot.scope.style.setProperty("--frame-x", `${frameX}px`);
    plot.scope.style.setProperty("--frame-y", `${frameY}px`);
    scopeFrame(plot);

    const { canvas, context } = plot;
    const traceWidth = columns * cellWidth;
    const traceHeight = plot.signalRows * cellHeight;
    const { fontSize, fontFamily } = getComputedStyle(plot.scope);
    canvas.style.inlineSize = `${traceWidth}px`;
    canvas.style.blockSize = `${traceHeight}px`;
    canvas.width = Math.round(traceWidth * pixelRatio);
    canvas.height = Math.round(traceHeight * pixelRatio);
    context.setTransform(canvas.width / traceWidth, 0, 0, canvas.height / traceHeight, 0, 0);
    context.font = `${fontSize} ${fontFamily}`;
    context.textAlign = "center";
    context.textBaseline = "middle";
  }

  lastPaintedSample = -1;
  paintScopes();
}

function animate(timestamp) {
  if (previousFrame === null) {
    previousFrame = timestamp;
  } else if (timestamp - previousFrame >= frameInterval) {
    elapsed += Math.min(timestamp - previousFrame, 100) / 1000;
    previousFrame = timestamp;
    paintScopes();
  }

  frameId = window.requestAnimationFrame(animate);
}

function syncMotion() {
  if (frameId !== null) {
    window.cancelAnimationFrame(frameId);
    frameId = null;
  }

  previousFrame = null;
  if (reducedMotion.matches) {
    paintScopes();
  } else if (!document.hidden) {
    frameId = window.requestAnimationFrame(animate);
  }
}

sizeScopes();
window.addEventListener("resize", sizeScopes);
document.addEventListener("visibilitychange", syncMotion);
reducedMotion.addEventListener("change", syncMotion);
syncMotion();
