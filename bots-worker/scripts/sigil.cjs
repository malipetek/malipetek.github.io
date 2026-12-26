/*
 * PTech Bots — "Familiars" generated agent sigils (reference implementation).
 *
 * One character per bot, deterministic from the bot's seed string. Pure JS, no
 * dependencies: loads as a classic <script> in the mock/gallery (window.PTechSigil)
 * and as CommonJS in the icon build (docs/bots/mock has "type": "commonjs").
 *
 * The design contract lives in docs/bots/design.md §1. If you change a draw
 * order, a palette entry or a shape, bump FORMAT_VERSION: every existing bot
 * icon changes with it, so changes must be deliberate.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.PTechSigil = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var FORMAT_VERSION = 1;
  var VIEWBOX = 64;
  var TILE_RADIUS = 14; // 21.9% of 64 — the rounded "app tile" corner

  /*
   * 12 curated palettes. Every value was contrast-checked (design.md §1.4):
   *   cut/body >= 6.5 : 1 (face features must read at 16 px)
   *   body/field both gradient stops >= 3 : 1
   *   crest/field both gradient stops >= 3 : 1
   *   accent.base vs white and vs dark bg >= 3 : 1 (focus ring, graphics)
   *   accent.strong vs white >= 4.5 : 1 (button with white label)
   *   accent.textLight vs white and vs #f8f7f4 >= 4.5 : 1
   *   accent.textDark vs #0f0e0c >= 4.5 : 1
   */
  var PALETTES = [
    { key: 'ember', name: 'Ember', field: ['#ff7b3d', '#e8460c'], body: '#20120b', cut: '#ffe9d8', crest: '#2a1208',
      accent: { base: '#ff5a1f', strong: '#c43c0a', textLight: '#b83b0a', textDark: '#ff8a5c' } },
    { key: 'tidal', name: 'Tidal', field: ['#1c86db', '#0c58b8'], body: '#f3f8ff', cut: '#0d4ea6', crest: '#fff3d6',
      accent: { base: '#1e7be0', strong: '#0f5fc2', textLight: '#0c56b0', textDark: '#6fb5ff' } },
    { key: 'moss', name: 'Moss', field: ['#2f9050', '#166a3b'], body: '#f5f2d0', cut: '#0f4f2c', crest: '#fff3d6',
      accent: { base: '#1e8a4c', strong: '#14703c', textLight: '#14663a', textDark: '#6fd08d' } },
    { key: 'iris', name: 'Iris', field: ['#8c6bf0', '#5b3ad6'], body: '#f7ecff', cut: '#4526b8', crest: '#fff3d6',
      accent: { base: '#6c4ce0', strong: '#5535cc', textLight: '#5232c4', textDark: '#b7a2ff' } },
    { key: 'punch', name: 'Punch', field: ['#f04e7e', '#ce2a62'], body: '#fff0f3', cut: '#a81a4b', crest: '#fff3d6',
      accent: { base: '#e23e74', strong: '#c02358', textLight: '#b21e50', textDark: '#ff8fae' } },
    { key: 'gilt', name: 'Gilt', field: ['#f6b73c', '#e08a12'], body: '#22170a', cut: '#ffefc9', crest: '#3b1f06',
      accent: { base: '#c97a00', strong: '#9a5a00', textLight: '#8a5200', textDark: '#ffc24d' } },
    { key: 'jade', name: 'Jade', field: ['#3ecfb2', '#0e9488'], body: '#082b28', cut: '#e6fff8', crest: '#1a1510',
      accent: { base: '#0e9d8f', strong: '#0a7a70', textLight: '#0a6e66', textDark: '#5be0c8' } },
    { key: 'ink', name: 'Ink', field: ['#3a322b', '#17130f'], body: '#f4c24f', cut: '#1a1510', crest: '#ffd166',
      accent: { base: '#b87a00', strong: '#8a5a00', textLight: '#835400', textDark: '#f4c24f' } },
    { key: 'sky', name: 'Sky', field: ['#bfe0ff', '#7fb6f2'], body: '#12294a', cut: '#f4faff', crest: '#12294a',
      accent: { base: '#3f8fe6', strong: '#1b6fcb', textLight: '#145fad', textDark: '#8fc2ff' } },
    { key: 'clay', name: 'Clay', field: ['#ffb59a', '#f58b70'], body: '#3b160d', cut: '#fff1e8', crest: '#5a1f10',
      accent: { base: '#e8703f', strong: '#b5481f', textLight: '#a63f18', textDark: '#ffa587' } },
    { key: 'lime', name: 'Lime', field: ['#c6e86a', '#86c63b'], body: '#1a2a0c', cut: '#f5ffe0', crest: '#1a2a0c',
      accent: { base: '#629a1b', strong: '#4f7d12', textLight: '#476f10', textDark: '#b9e36b' } },
    { key: 'night', name: 'Night', field: ['#4b5bd6', '#282f8c'], body: '#e9ecff', cut: '#1e2470', crest: '#ffe08a',
      accent: { base: '#4e62e8', strong: '#3849c8', textLight: '#3344bc', textDark: '#9da9ff' } }
  ];

  var FAMILIES = ['orb', 'totem', 'lozenge', 'pod', 'jelly'];
  var CRESTS = ['none', 'antennae', 'halo', 'crown', 'horns', 'ears', 'sprout'];
  var EYES = ['dots', 'visor', 'rings', 'lens', 'tall', 'happy', 'sleep'];
  var MOUTHS = ['none', 'smile', 'beak', 'o', 'tongue', 'grin'];
  var MARKS = ['none', 'blush', 'spots', 'shade', 'shine'];

  /* Body families. Each gives a silhouette, a face line (ey), eye spacing (dx)
     and where crests attach (attach is the y at which the head is wide enough
     to hold a crest base). */
  var BODIES = {
    orb: { top: 18, attach: 23, ey: 35.5, dx: 7.3 },
    totem: { top: 14, attach: 20, ey: 34, dx: 7.2 },
    lozenge: { top: 12.9, attach: 25.5, ey: 34.2, dx: 6.4 },
    pod: { top: 18.6, attach: 26, ey: 35.4, dx: 8.0 },
    jelly: { top: 13, attach: 20, ey: 34, dx: 7.4 }
  };

  function hash(seed) {
    var str = String(seed);
    var h = 1779033703 ^ str.length;
    for (var i = 0; i < str.length; i++) {
      h = Math.imul(h ^ str.charCodeAt(i), 3432918353);
      h = (h << 13) | (h >>> 19);
    }
    h = Math.imul(h ^ (h >>> 16), 2246822507);
    h = Math.imul(h ^ (h >>> 13), 3266489909);
    return (h ^ (h >>> 16)) >>> 0;
  }

  function mulberry32(a) {
    return function () {
      a |= 0;
      a = (a + 0x6d2b79f5) | 0;
      var t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  var GRADIENTS = [
    ['0%', '0%', '100%', '100%'],
    ['100%', '0%', '0%', '100%'],
    ['0%', '0%', '0%', '100%'],
    ['0%', '0%', '100%', '0%']
  ];

  /** Resolve a seed into its full, stable character description. */
  function sigilFor(seed) {
    var rng = mulberry32(hash(seed));
    function pick(list) { return list[Math.floor(rng() * list.length)]; }
    function range(a, b) { return a + rng() * (b - a); }

    // Draw order is part of the contract: append new draws at the end only.
    var palette = pick(PALETTES);
    var family = pick(FAMILIES);
    var crest = pick(CRESTS);
    var eyes = pick(EYES);
    var mouth = pick(MOUTHS);
    var mark = pick(MARKS);
    var grad = Math.floor(rng() * GRADIENTS.length);
    var tilt = Math.round(range(-5, 5) * 10) / 10;
    var scale = Math.round(range(0.95, 1.05) * 1000) / 1000;
    var look = Math.round(range(-1, 1) * 100) / 100; // pupil glance, -1 left .. 1 right
    var spread = Math.round(range(0.85, 1.18) * 100) / 100; // antennae reach
    var lean = Math.round(range(-1, 1) * 100) / 100; // crest asymmetry
    var seedHash = '0x' + hash(seed).toString(16).padStart(8, '0');

    return {
      version: FORMAT_VERSION,
      seed: String(seed),
      hash: seedHash,
      palette: palette,
      accent: palette.accent,
      parts: { family: family, crest: crest, eyes: eyes, mouth: mouth, mark: mark },
      params: { grad: grad, tilt: tilt, scale: scale, look: look, spread: spread, lean: lean }
    };
  }

  /* ————— silhouettes (used for fill and for the marks clipPath) ————— */
  function bodyMarkup(family, fill) {
    switch (family) {
      case 'orb':
        return '<ellipse cx="32" cy="35" rx="18.5" ry="17" fill="' + fill + '"/>';
      case 'totem':
        return '<path d="M14.5 31C14.5 19.5 22 14 32 14s17.5 5.5 17.5 17v10c0 6.5-7 10-17.5 10S14.5 47.5 14.5 41Z" fill="' + fill + '"/>';
      case 'lozenge':
        return '<rect x="18.5" y="18.5" width="27" height="27" rx="7" transform="rotate(45 32 32)" fill="' + fill + '"/>';
      case 'pod':
        return '<rect x="13" y="20" width="38" height="28" rx="14" transform="rotate(-8 32 34)" fill="' + fill + '"/>';
      case 'jelly':
        return '<path d="M14 31c0-12 8-18 18-18s18 6 18 18v12c0 4.5-3.5 6.5-7 4-2.5-2-5 2.5-11 2.5s-8.5-4.5-11-2.5c-3.5 2.5-7 0.5-7-4Z" fill="' + fill + '"/>';
      default:
        return '';
    }
  }

  /* ————— crests: drawn after the body, before the face ————— */
  function crestMarkup(name, body, detail, lean, spread) {
    var top = body.top, at = body.attach;
    var reach = spread == null ? 1 : spread;
    var flip = '<g transform="translate(64 0) scale(-1 1)">';
    switch (name) {
      case 'antennae': {
        var yL = Math.max(5.4, 8.2 + lean * 2.2);
        var yR = Math.max(5.4, 8.8 - lean * 2.2);
        var spreadX = 8.9 * reach;
        var lx = 32 - spreadX, rx = 32 + spreadX;
        return '<g fill="none" stroke="' + detail + '" stroke-width="3.2" stroke-linecap="round">' +
          '<path d="M26.4 ' + (at + 1) + 'L' + (lx + 0.3).toFixed(2) + ' ' + yL + '"/>' +
          '<path d="M37.6 ' + (at + 1) + 'L' + (rx - 0.3).toFixed(2) + ' ' + yR + '"/></g>' +
          '<g fill="' + detail + '"><circle cx="' + lx.toFixed(2) + '" cy="' + yL + '" r="3.1"/><circle cx="' + rx.toFixed(2) + '" cy="' + yR + '" r="3.1"/></g>';
      }
      case 'halo': {
        var cy = Math.max(7.6, top - 5.4);
        return '<ellipse cx="32" cy="' + cy + '" rx="11.6" ry="3.7" fill="none" stroke="' + detail + '" stroke-width="3.4"/>';
      }
      case 'crown': {
        var base = at - 1.5;
        var peak = Math.max(4.8, at - 11.5);
        var side = Math.max(peak + 3.4, at - 8.2);
        var valley = Math.max(peak + 2.4, at - 5);
        return '<path d="M' + (32 - 11.5) + ' ' + base +
          'L' + (32 - 11.5 + lean * 1.2) + ' ' + side +
          'L' + (32 - 4.2) + ' ' + valley +
          'L32 ' + peak +
          'L' + (32 + 4.2) + ' ' + valley +
          'L' + (32 + 11.5 + lean * 1.2) + ' ' + side +
          'L' + (32 + 11.5) + ' ' + base + 'Z" fill="' + detail +
          '" stroke="' + detail + '" stroke-width="3" stroke-linejoin="round"/>';
      }
      case 'horns': {
        var hornTop = Math.max(5.2, top - 8.6);
        var d = 'M27.2 ' + at + 'C19.6 ' + (at - 4.4) + ' 18.4 ' + (hornTop + 4.5) + ' 22.4 ' + hornTop +
          'C24.2 ' + (at - 6.4) + ' 27.2 ' + (at - 3.4) + ' 31 ' + (at - 1.6) + 'Z';
        return '<path d="' + d + '" fill="' + detail + '" stroke="' + detail + '" stroke-width="2.4" stroke-linejoin="round"/>' +
          flip + '<path d="' + d + '" fill="' + detail + '" stroke="' + detail + '" stroke-width="2.4" stroke-linejoin="round"/></g>';
      }
      case 'ears': {
        var tip = Math.max(5.4, top - 7.6);
        var base = at - 0.6;
        var e = 'M' + (32 - 17.4) + ' ' + base + 'L' + (32 - 15.4 + lean * 0.8) + ' ' + tip + 'L' + (32 - 4.2) + ' ' + (top - 0.2) + 'Z';
        return '<path d="' + e + '" fill="' + detail + '" stroke="' + detail + '" stroke-width="4.4" stroke-linejoin="round"/>' +
          flip + '<path d="' + e + '" fill="' + detail + '" stroke="' + detail + '" stroke-width="4.4" stroke-linejoin="round"/></g>';
      }
      case 'sprout': {
        var sTop = Math.max(9.4, top - 6.4);
        var lx = 26.3, ly = sTop + 0.4 + lean * 1.6;
        var rx = 37.7, ry = sTop - 1.4 - lean * 1.6;
        return '<path d="M32 ' + (at - 1) + 'L32 ' + (sTop + 0.6) + '" fill="none" stroke="' + detail + '" stroke-width="3.2" stroke-linecap="round"/>' +
          '<ellipse cx="' + lx + '" cy="' + ly + '" rx="6.4" ry="3.5" transform="rotate(-30 ' + lx + ' ' + ly + ')" fill="' + detail + '"/>' +
          '<ellipse cx="' + rx + '" cy="' + ry + '" rx="6.4" ry="3.5" transform="rotate(32 ' + rx + ' ' + ry + ')" fill="' + detail + '"/>';
      }
      default:
        return '';
    }
  }

  /* ————— eyes: returns { svg, cut, body } ————— */
  function eyesMarkup(name, body, cut, bodyFill, look, boost) {
    var ey = body.ey, dx = body.dx * boost;
    var px = Math.round(look * 1.8 * 10) / 10;
    switch (name) {
      case 'dots':
        return '<g fill="' + cut + '"><circle cx="' + (32 - dx) + '" cy="' + ey + '" r="' + (3.6 * boost) + '"/><circle cx="' + (32 + dx) + '" cy="' + ey + '" r="' + (3.6 * boost) + '"/></g>';
      case 'visor': {
        var w = 11.6 * boost;
        return '<rect x="' + (32 - w) + '" y="' + (ey - 4.6 * boost) + '" width="' + (2 * w) + '" height="' + (9.2 * boost) + '" rx="' + (4.6 * boost) + '" fill="' + cut + '"/>' +
          '<g fill="' + bodyFill + '"><circle cx="' + (32 - dx * 0.82 + px) + '" cy="' + (ey + 0.2) + '" r="' + (2.25 * boost) + '"/><circle cx="' + (32 + dx * 0.82 + px) + '" cy="' + (ey + 0.2) + '" r="' + (2.25 * boost) + '"/></g>';
      }
      case 'rings':
        return '<g fill="none" stroke="' + cut + '" stroke-width="' + (3.0 * boost) + '"><circle cx="' + (32 - dx) + '" cy="' + ey + '" r="' + (4.5 * boost) + '"/><circle cx="' + (32 + dx) + '" cy="' + ey + '" r="' + (4.5 * boost) + '"/></g>';
      case 'lens': {
        var cy = ey - 0.4;
        var r = 7.5 * boost;
        var pr = 3.2 * boost;
        return '<circle cx="32" cy="' + cy + '" r="' + r + '" fill="' + cut + '"/>' +
          '<circle cx="' + (32 + px * 1.25) + '" cy="' + (cy + 0.3) + '" r="' + pr + '" fill="' + bodyFill + '"/>' +
          '<circle cx="' + (32 + px * 1.25 + 1.2) + '" cy="' + (cy - 0.9) + '" r="' + (1.05 * boost) + '" fill="' + cut + '"/>';
      }
      case 'tall':
        return '<g fill="' + cut + '"><rect x="' + (32 - dx - 2.7 * boost) + '" y="' + (ey - 4.9 * boost) + '" width="' + (5.4 * boost) + '" height="' + (9.8 * boost) + '" rx="' + (2.7 * boost) + '"/>' +
          '<rect x="' + (32 + dx - 2.7 * boost) + '" y="' + (ey - 4.9 * boost) + '" width="' + (5.4 * boost) + '" height="' + (9.8 * boost) + '" rx="' + (2.7 * boost) + '"/></g>';
      case 'happy': {
        var a = 4.5 * boost, lift = 5.4 * boost;
        var d = 'M' + (32 - dx - a) + ' ' + (ey + 1.6) + 'Q' + (32 - dx) + ' ' + (ey - lift) + ' ' + (32 - dx + a) + ' ' + (ey + 1.6) +
          'M' + (32 + dx - a) + ' ' + (ey + 1.6) + 'Q' + (32 + dx) + ' ' + (ey - lift) + ' ' + (32 + dx + a) + ' ' + (ey + 1.6);
        return '<path d="' + d + '" fill="none" stroke="' + cut + '" stroke-width="' + (3.1 * boost) + '" stroke-linecap="round"/>';
      }
      case 'sleep': {
        var l = 4.8 * boost;
        var d2 = 'M' + (32 - dx - l) + ' ' + (ey + 0.2) + 'L' + (32 - dx + l) + ' ' + (ey + 0.2) +
          'M' + (32 + dx - l) + ' ' + (ey + 0.2) + 'L' + (32 + dx + l) + ' ' + (ey + 0.2);
        return '<path d="' + d2 + '" fill="none" stroke="' + cut + '" stroke-width="' + (3.3 * boost) + '" stroke-linecap="round"/>';
      }
      default:
        return '';
    }
  }

  function mouthMarkup(name, body, cut, bodyFill) {
    var my = body.ey + 9.0;
    switch (name) {
      case 'smile':
        return '<path d="M26.6 ' + (my - 1.8) + 'Q32 ' + (my + 3.4) + ' 37.4 ' + (my - 1.8) + '" fill="none" stroke="' + cut + '" stroke-width="3" stroke-linecap="round"/>';
      case 'beak':
        return '<rect x="28.4" y="' + (my - 3.6) + '" width="7.2" height="7.2" rx="1.8" transform="rotate(45 32 ' + my + ')" fill="' + cut + '"/>';
      case 'o':
        return '<circle cx="32" cy="' + my + '" r="2.8" fill="' + cut + '"/>';
      case 'tongue':
        return '<rect x="29" y="' + (my - 2.8) + '" width="6" height="8" rx="3" fill="' + cut + '"/>' +
          '<path d="M32 ' + (my + 1.4) + 'L32 ' + (my + 3.6) + '" stroke="' + bodyFill + '" stroke-width="1.4" stroke-linecap="round" opacity=".55"/>';
      case 'grin':
        return '<rect x="25.6" y="' + (my - 2.4) + '" width="12.8" height="5" rx="2.5" fill="' + cut + '"/>' +
          '<path d="M29.6 ' + (my - 1.6) + 'V' + (my + 1.2) + 'M34.4 ' + (my - 1.6) + 'V' + (my + 1.2) + '" stroke="' + body.body + '" stroke-width="1.4" stroke-linecap="round"/>';
      default:
        return '';
    }
  }

  function marksMarkup(name, body, cut) {
    var ey = body.ey;
    switch (name) {
      case 'blush':
        return '<g fill="' + cut + '" opacity=".5"><ellipse cx="' + (32 - 13.4) + '" cy="' + (ey + 5.4) + '" rx="3.6" ry="2.2"/><ellipse cx="' + (32 + 13.4) + '" cy="' + (ey + 5.4) + '" rx="3.6" ry="2.2"/></g>';
      case 'spots':
        return '<g fill="' + cut + '" opacity=".55"><circle cx="32" cy="' + (ey - 10.8) + '" r="1.5"/><circle cx="28.2" cy="' + (ey - 9.2) + '" r="1.5"/><circle cx="35.8" cy="' + (ey - 9.2) + '" r="1.5"/></g>';
      case 'shade':
        return '<rect x="8" y="' + (ey + 6.2) + '" width="48" height="34" fill="' + cut + '" opacity=".13"/>';
      case 'shine':
        return '<ellipse cx="23" cy="' + (ey - 10.5) + '" rx="6.6" ry="2.6" transform="rotate(-24 23 ' + (ey - 10.5) + ')" fill="' + cut + '" opacity=".26"/>';
      default:
        return '';
    }
  }

  function esc(value) {
    return String(value == null ? '' : value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
  }

  /**
   * Render the sigil as a standalone SVG string.
   * opts:
   *   id       unique prefix for gradient/clip/mask ids (required when inlining)
   *   variant  'tile' (default; rounded tile), 'square' (apple-touch / full bleed),
   *            'maskable' (full bleed, glyph at 76% inside the safe circle),
   *            'mono' (white glyph on transparent, for push badge)
   *   compact  true for output <= 32 px: eyes enlarged 14%, mouth & marks dropped
   *   size     px for width/height attributes (default 64)
   *   title    accessible title; omit for decorative (aria-hidden="true")
   *   class    class attribute
   */
  function renderSvg(seed, opts) {
    opts = opts || {};
    var d = sigilFor(seed);
    var id = String(opts.id || 'sg' + d.hash.slice(2));
    var variant = opts.variant || 'tile';
    var compact = !!opts.compact;
    var size = opts.size || 64;
    var p = d.palette;
    var params = d.params;
    var fam = BODIES[d.parts.family];
    var tilt = params.tilt, scale = params.scale;

    if (variant === 'mono') {
      // White silhouette with the eyes knocked out. Mouths and marks are too
      // fine for a 96 px notification badge, so they are left out.
      // White silhouette with the eyes knocked out. Mouths and marks are too
      // fine for a notification badge, so they are left out.
      return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="' + size + '" height="' + size + '"' + (opts.title ? ' role="img" aria-label="' + esc(opts.title) + '"' : ' aria-hidden="true"') + '>' +
        '<defs><mask id="' + id + '-m"><rect width="64" height="64" fill="#000"/>' +
        '<g transform="translate(32 32) rotate(' + tilt + ') scale(' + (scale * 1.04) + ') translate(-32 -32)">' +
        bodyMarkup(d.parts.family, '#fff') +
        crestMarkup(d.parts.crest, fam, '#fff', params.lean, params.spread) +
        eyesMarkup(d.parts.eyes, fam, '#000', '#000', 0, 1.08) +
        '</g></mask></defs>' +
        '<rect width="64" height="64" fill="#fff" mask="url(#' + id + '-m)"/></svg>';
    }

    var g = GRADIENTS[params.grad];
    var cut = p.cut, bodyFill = p.body, detail = p.crest;
    var glyphScale = scale * (variant === 'square' ? 1.08 : variant === 'maskable' ? 0.76 : 1);

    var marks = compact ? '' : marksMarkup(d.parts.mark, fam, cut);
    var eyes = eyesMarkup(d.parts.eyes, fam, cut, bodyFill, params.look, compact ? 1.14 : 1);
    var mouth = compact ? '' : mouthMarkup(d.parts.mouth, fam, cut, bodyFill);

    // Backdrop geometry. 'tile' gets transparent corners; the others are opaque.
    var rx = variant === 'tile' ? TILE_RADIUS : 0;
    var field = '<rect width="64" height="64" rx="' + rx + '" fill="url(#' + id + '-g)"/>';

    // The tile is opaque on both schemes. In dark browser chrome a light inner rim
    // keeps dark-field tiles (Ink) from dissolving into the toolbar; light chrome
    // gets a faint dark rim so pale tiles (Sky, Lime) hold their edge.
    var rim = variant === 'tile'
      ? '<rect class="rim" x="0.5" y="0.5" width="63" height="63" rx="' + (TILE_RADIUS - 0.5) + '" fill="none" stroke-width="1"/>'
      : '';

    var style = variant === 'tile'
      ? '<style>.rim{stroke:#16140f;stroke-opacity:.14}.rim-dark{stroke:#f6f0e7;stroke-opacity:.42;display:none}@media (prefers-color-scheme:dark){.rim{display:none}.rim-dark{display:block}}</style>'
      : '';
    var rimDark = variant === 'tile'
      ? '<rect class="rim-dark" x="0.5" y="0.5" width="63" height="63" rx="' + (TILE_RADIUS - 0.5) + '" fill="none" stroke-width="1"/>'
      : '';

    return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="' + size + '" height="' + size + '"' +
      (opts.class ? ' class="' + esc(opts.class) + '"' : '') +
      (opts.title ? ' role="img" aria-label="' + esc(opts.title) + '"' : ' aria-hidden="true"') + '>' +
      (opts.title ? '<title>' + esc(opts.title) + '</title>' : '') +
      '<defs>' + style +
      '<linearGradient id="' + id + '-g" x1="' + g[0] + '" y1="' + g[1] + '" x2="' + g[2] + '" y2="' + g[3] + '">' +
      '<stop offset="0" stop-color="' + p.field[0] + '"/><stop offset="1" stop-color="' + p.field[1] + '"/></linearGradient>' +
      '<clipPath id="' + id + '-c">' + bodyMarkup(d.parts.family, '#000') + '</clipPath>' +
      '</defs>' +
      field + rim + rimDark +
      '<g transform="translate(32 32) rotate(' + tilt + ') scale(' + glyphScale + ') translate(-32 -32)">' +
      bodyMarkup(d.parts.family, bodyFill) +
      crestMarkup(d.parts.crest, fam, detail, params.lean, params.spread) +
      (marks ? '<g clip-path="url(#' + id + '-c)">' + marks + '</g>' : '') +
      eyes + mouth +
      '</g></svg>';
  }

  /** The CSS custom properties a bot page sets from its generated accent. */
  function accentCss(seed) {
    var p = sigilFor(seed).palette;
    return ':root{--bot-accent:' + p.accent.base + ';--ui-accent:' + p.accent.base + ';--ui-accent-strong:' + p.accent.strong + ';--ui-focus:' + p.accent.base + '}' +
      ':root,[data-theme="light"]{--ui-accent-text:' + p.accent.textLight + '}' +
      '[data-theme="dark"]{--ui-accent-text:' + p.accent.textDark + '}' +
      '@media (prefers-color-scheme:dark){:root:not([data-theme="light"]){--ui-accent-text:' + p.accent.textDark + '}}';
  }

  /** Output files for one bot's icon set (design.md §1.6). */
  function outputs(seed) {
    var list = [
      { file: 'favicon.svg', variant: 'tile', px: null, compact: false },
      { file: 'favicon-32.png', variant: 'tile', px: 32, compact: true },
      { file: 'favicon-16.png', variant: 'tile', px: 16, compact: true },
      { file: 'favicon.ico', ico: [16, 32] },
      { file: 'apple-touch-icon.png', variant: 'square', px: 180, compact: false },
      { file: 'icon-192.png', variant: 'tile', px: 192, compact: false },
      { file: 'icon-512.png', variant: 'tile', px: 512, compact: false },
      { file: 'icon-maskable-512.png', variant: 'maskable', px: 512, compact: false },
      { file: 'badge-96.png', variant: 'mono', px: 96, compact: false }
    ];
    return list.map(function (o) {
      return Object.assign({ seed: String(seed) }, o);
    });
  }

  return {
    FORMAT_VERSION: FORMAT_VERSION,
    VIEWBOX: VIEWBOX,
    PALETTES: PALETTES,
    FAMILIES: FAMILIES,
    CRESTS: CRESTS,
    EYES: EYES,
    MOUTHS: MOUTHS,
    MARKS: MARKS,
    hash: hash,
    sigilFor: sigilFor,
    renderSvg: renderSvg,
    accentCss: accentCss,
    outputs: outputs
  };
});
