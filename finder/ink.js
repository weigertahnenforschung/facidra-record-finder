// Existing local paper/ink classifier, shared with the record finder.
function analyzeImageElementForInkOnPaper(imgEl) {
      const targetW = 240;
      const ratio = (imgEl.naturalHeight || 180) / (imgEl.naturalWidth || 240);
      const targetH = Math.max(80, Math.round(targetW * ratio));

      const canvas = document.createElement('canvas');
      canvas.width = targetW;
      canvas.height = targetH;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(imgEl, 0, 0, targetW, targetH);

      const imgData = ctx.getImageData(0, 0, targetW, targetH).data;

      // Äußeren Scan-Rand (7 %) ausklammern
      const x0 = Math.floor(targetW * 0.07);
      const x1 = Math.ceil(targetW * 0.93);
      const y0 = Math.floor(targetH * 0.07);
      const y1 = Math.ceil(targetH * 0.93);
      const innerW = x1 - x0;
      const innerH = y1 - y0;

      const lum = new Float32Array(targetW * targetH);
      const satArr = new Float32Array(targetW * targetH);
      const isPaper = new Uint8Array(targetW * targetH);

      let totalInner = 0;
      let paperCount = 0;

      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const idx = y * targetW + x;
          const pIdx = idx * 4;
          const r = imgData[pIdx];
          const g = imgData[pIdx + 1];
          const b = imgData[pIdx + 2];

          const l = 0.299 * r + 0.587 * g + 0.114 * b;
          const maxC = Math.max(r, g, b);
          const minC = Math.min(r, g, b);
          const sat = maxC > 0 ? (maxC - minC) / maxC : 0;
          const warmth = r - b;

          lum[idx] = l;
          satArr[idx] = sat;
          totalInner++;

          if (l >= 106 && l <= 253 && sat <= 0.42 && warmth >= -15 && warmth <= 88) {
            isPaper[idx] = 1;
            paperCount++;
          }
        }
      }

      const paperRatio = totalInner > 0 ? paperCount / totalInner : 0;

      if (paperRatio < 0.38) {
        return {
          hasText: false,
          pageCategory: 'cover',
          paperRatio: Number(paperRatio.toFixed(3)),
          inkRatio: 0,
          cvReason: 'Buchrücken / Einband (kein Papier/Pergament)'
        };
      }

      const gridCols = 16;
      const gridRows = 12;
      const blockPaperL = new Float32Array(gridCols * gridRows);

      for (let gy = 0; gy < gridRows; gy++) {
        const by0 = y0 + Math.floor((gy * innerH) / gridRows);
        const by1 = y0 + Math.floor(((gy + 1) * innerH) / gridRows);
        for (let gx = 0; gx < gridCols; gx++) {
          const bx0 = x0 + Math.floor((gx * innerW) / gridCols);
          const bx1 = x0 + Math.floor(((gx + 1) * innerW) / gridCols);

          const samples = [];
          for (let y = by0; y < by1; y++) {
            for (let x = bx0; x < bx1; x++) {
              const idx = y * targetW + x;
              if (isPaper[idx]) samples.push(lum[idx]);
            }
          }
          if (samples.length >= 6) {
            samples.sort(function(a, b) { return a - b; });
            blockPaperL[gy * gridCols + gx] = samples[Math.floor(samples.length * 0.75)];
          } else {
            blockPaperL[gy * gridCols + gx] = 0;
          }
        }
      }

      let inkPixels = 0;
      let activeTextRows = 0;

      for (let y = y0 + 1; y < y1 - 1; y++) {
        const gy = Math.min(gridRows - 1, Math.floor(((y - y0) * gridRows) / innerH));
        let rowInk = 0;

        for (let x = x0 + 1; x < x1 - 1; x++) {
          const gx = Math.min(gridCols - 1, Math.floor(((x - x0) * gridCols) / innerW));
          const refPaperL = blockPaperL[gy * gridCols + gx];
          if (refPaperL < 108) continue;

          const idx = y * targetW + x;
          const l = lum[idx];
          const sat = satArr[idx];
          const drop = refPaperL - l;

          if (drop >= 24 && l <= 185 && sat <= 0.48) {
            const edgeDiff = Math.max(
              Math.abs(l - lum[idx - 1]),
              Math.abs(l - lum[idx + 1]),
              Math.abs(l - lum[idx - targetW]),
              Math.abs(l - lum[idx + targetW])
            );
            if (edgeDiff >= 16) {
              inkPixels++;
              rowInk++;
            }
          }
        }

        if (rowInk >= 3) {
          activeTextRows++;
        }
      }

      const inkRatio = paperCount > 0 ? inkPixels / paperCount : 0;
      const activeRowsRatio = innerH > 0 ? activeTextRows / innerH : 0;

      if (inkRatio > 0.45) {
        return {
          hasText: false,
          pageCategory: 'cover',
          paperRatio: Number(paperRatio.toFixed(3)),
          inkRatio: Number(inkRatio.toFixed(4)),
          cvReason: 'Vorsatzmuster / Einband'
        };
      }

      if (inkRatio >= 0.011 && activeRowsRatio >= 0.14) {
        return {
          hasText: true,
          pageCategory: 'text',
          paperRatio: Number(paperRatio.toFixed(3)),
          inkRatio: Number(inkRatio.toFixed(4)),
          cvReason: 'Papier/Pergament mit Tinten-Text'
        };
      }

      return {
        hasText: false,
        pageCategory: 'blank',
        paperRatio: Number(paperRatio.toFixed(3)),
        inkRatio: Number(inkRatio.toFixed(4)),
        cvReason: 'Leere Seite / Anfangsblatt ohne Einträge'
      };
    }
module.exports = analyzeImageElementForInkOnPaper;
