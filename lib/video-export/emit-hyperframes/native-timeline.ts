/**
 * Lightweight, self-contained deterministic timeline runtime emitted with every
 * video-export composition.
 *
 * Implements the seekable, paused-by-default timeline contract expected by
 * Hyperframes (`window.__timelines[compositionId]`) without external animation
 * libraries or wall-clock APIs (`requestAnimationFrame`, `Date.now`,
 * `performance.now`, `Math.random`).
 *
 * Determinism model: every seek (`seek`, `time`, `totalTime`, `progress`)
 * replays all scheduled tweens chronologically from captured target baselines,
 * so cold seeks, forward seeks, backward seeks, and repeated seeks to the same
 * timestamp produce identical DOM and object state.
 *
 * Pure: exports JavaScript source text only; no DOM or runtime dependencies.
 */

export const DEFAULT_TIMELINE_SCRIPT_PATH = 'assets/runtime/timeline.js';

export const NATIVE_TIMELINE_SCRIPT = `(function (global) {
  'use strict';

  var META_KEYS = {
    duration: true,
    ease: true,
    repeat: true,
    repeatDelay: true,
    immediateRender: true,
    delay: true,
  };

  var TRANSFORM_KEYS = {
    x: true,
    y: true,
    scale: true,
    scaleX: true,
    scaleY: true,
    rotation: true,
  };

  function linear(p) {
    return p;
  }

  function resolveEase(ease) {
    if (typeof ease === 'function') return ease;
    if (!ease || ease === 'none' || ease === 'linear') return linear;
    if (ease === 'power1.in') return function (p) { return p * p; };
    if (ease === 'power1.out') return function (p) { return 1 - (1 - p) * (1 - p); };
    if (ease === 'power1.inOut') {
      return function (p) { return p < 0.5 ? 2 * p * p : 1 - Math.pow(-2 * p + 2, 2) / 2; };
    }
    if (ease === 'power2.in') return function (p) { return p * p * p; };
    if (ease === 'power2.out') return function (p) { return 1 - Math.pow(1 - p, 3); };
    if (ease === 'power2.inOut') {
      return function (p) { return p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2; };
    }
    return linear;
  }

  function fmt(n) {
    if (Math.abs(n) < 1e-7) return '0';
    return String(Math.round(n * 1e5) / 1e5);
  }

  function clamp01(n) {
    return n < 0 ? 0 : n > 1 ? 1 : n;
  }

  function isDomElement(target) {
    return Boolean(target && typeof target === 'object' && target.nodeType === 1 && target.style);
  }

  function resolveTargets(spec) {
    if (!spec) return [];
    if (typeof spec === 'string') {
      if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') {
        return [];
      }
      return Array.prototype.slice.call(document.querySelectorAll(spec));
    }
    if (Array.isArray(spec)) return spec.filter(Boolean);
    if (typeof spec === 'object') return [spec];
    return [];
  }

  function copyPropVars(vars) {
    var out = {};
    if (!vars || typeof vars !== 'object') return out;
    var keys = Object.keys(vars);
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      if (META_KEYS[k]) continue;
      if (k === 'attr' && vars.attr && typeof vars.attr === 'object') {
        var attrCopy = {};
        var attrKeys = Object.keys(vars.attr);
        for (var j = 0; j < attrKeys.length; j++) {
          attrCopy[attrKeys[j]] = vars.attr[attrKeys[j]];
        }
        out.attr = attrCopy;
      } else {
        out[k] = vars[k];
      }
    }
    return out;
  }

  function readNumericAttr(el, name) {
    var raw = typeof el.getAttribute === 'function' ? el.getAttribute(name) : null;
    if (raw === null || raw === '') return 0;
    var parsed = parseFloat(raw);
    return Number.isFinite(parsed) ? parsed : 0;
  }

  function readComputedStyle(el) {
    if (typeof global.getComputedStyle === 'function') {
      try {
        return global.getComputedStyle(el);
      } catch (_err) {
        return null;
      }
    }
    return null;
  }

  function captureDomBaseline(el) {
    var computed = readComputedStyle(el);
    var inlineOpacity = el.style.opacity;
    var opacity = 1;
    if (inlineOpacity !== '' && inlineOpacity !== undefined) {
      var parsedInline = parseFloat(inlineOpacity);
      if (Number.isFinite(parsedInline)) opacity = parsedInline;
    } else if (typeof el.getAttribute === 'function' && el.getAttribute('opacity') !== null) {
      var parsedAttr = parseFloat(el.getAttribute('opacity'));
      if (Number.isFinite(parsedAttr)) opacity = parsedAttr;
    } else if (computed && computed.opacity !== '') {
      var parsedComputed = parseFloat(computed.opacity);
      if (Number.isFinite(parsedComputed)) opacity = parsedComputed;
    }

    var inlineVis = el.style.visibility;
    var visibility = inlineVis || (computed && computed.visibility) || 'visible';

    return {
      isDom: true,
      opacity: opacity,
      baseOpacityStyle: inlineOpacity || '',
      visibility: visibility,
      baseVisibilityStyle: inlineVis || '',
      baseDisplayStyle: el.style.display || '',
      baseTransform: el.style.transform || '',
      attrs: Object.create(null),
      styles: Object.create(null),
    };
  }

  function ensureBaselineProp(baseline, target, prop, attrKey) {
    if (baseline.isDom) {
      if (prop === 'attr' && attrKey !== undefined) {
        if (!(attrKey in baseline.attrs)) {
          baseline.attrs[attrKey] =
            typeof target.getAttribute === 'function' ? target.getAttribute(attrKey) : null;
        }
      } else if (
        prop !== 'autoAlpha' &&
        prop !== 'opacity' &&
        prop !== 'visibility' &&
        prop !== 'display' &&
        !TRANSFORM_KEYS[prop]
      ) {
        if (!(prop in baseline.styles)) {
          baseline.styles[prop] = target.style[prop] || '';
        }
      }
      return;
    }
    if (!(prop in baseline.props)) {
      baseline.props[prop] = target[prop];
    }
  }

  function createFreshState(baseline) {
    if (baseline.isDom) {
      var attrs = Object.create(null);
      var attrKeys = Object.keys(baseline.attrs);
      for (var i = 0; i < attrKeys.length; i++) {
        attrs[attrKeys[i]] = baseline.attrs[attrKeys[i]];
      }
      var styles = Object.create(null);
      var styleKeys = Object.keys(baseline.styles);
      for (var j = 0; j < styleKeys.length; j++) {
        styles[styleKeys[j]] = baseline.styles[styleKeys[j]];
      }
      return {
        isDom: true,
        opacity: baseline.opacity,
        opacityTouched: false,
        visibility: baseline.visibility,
        visibilityTouched: false,
        display: baseline.baseDisplayStyle,
        displayTouched: false,
        x: 0,
        y: 0,
        scaleX: 1,
        scaleY: 1,
        rotation: 0,
        hasTranslate: false,
        hasScale: false,
        hasRotation: false,
        transformTouched: false,
        attrs: attrs,
        attrTouched: Object.create(null),
        styles: styles,
        styleTouched: Object.create(null),
      };
    }
    var props = Object.create(null);
    var propKeys = Object.keys(baseline.props);
    for (var k = 0; k < propKeys.length; k++) {
      props[propKeys[k]] = baseline.props[propKeys[k]];
    }
    return {
      isDom: false,
      props: props,
      touched: Object.create(null),
      active: Object.create(null),
    };
  }

  function lerpValue(fromVal, toVal, p) {
    if (typeof fromVal === 'number' && typeof toVal === 'number') {
      return fromVal + (toVal - fromVal) * p;
    }
    return p >= 1 ? toVal : fromVal;
  }

  function getCurrentProp(state, baseline, target, prop) {
    if (!state.isDom) return state.props[prop];
    if (prop === 'autoAlpha' || prop === 'opacity') return state.opacity;
    if (prop === 'visibility') return state.visibility;
    if (prop === 'display') return state.display;
    if (prop === 'x') return state.x;
    if (prop === 'y') return state.y;
    if (prop === 'scale') return state.scaleX;
    if (prop === 'scaleX') return state.scaleX;
    if (prop === 'scaleY') return state.scaleY;
    if (prop === 'rotation') return state.rotation;
    return prop in state.styles ? state.styles[prop] : target.style[prop];
  }

  function setStateProp(state, prop, value, isActive) {
    if (!state.isDom) {
      state.props[prop] = value;
      state.touched[prop] = true;
      if (isActive) state.active[prop] = true;
      return;
    }
    if (prop === 'autoAlpha') {
      var a = clamp01(Number(value));
      state.opacity = a;
      state.opacityTouched = true;
      state.visibility = a <= 0 ? 'hidden' : 'visible';
      state.visibilityTouched = true;
      return;
    }
    if (prop === 'opacity') {
      state.opacity = clamp01(Number(value));
      state.opacityTouched = true;
      return;
    }
    if (prop === 'visibility') {
      state.visibility = String(value);
      state.visibilityTouched = true;
      return;
    }
    if (prop === 'display') {
      state.display = String(value);
      state.displayTouched = true;
      return;
    }
    if (prop === 'x') {
      state.x = Number(value);
      state.hasTranslate = true;
      state.transformTouched = true;
      return;
    }
    if (prop === 'y') {
      state.y = Number(value);
      state.hasTranslate = true;
      state.transformTouched = true;
      return;
    }
    if (prop === 'scale') {
      var s = Number(value);
      state.scaleX = s;
      state.scaleY = s;
      state.hasScale = true;
      state.transformTouched = true;
      return;
    }
    if (prop === 'scaleX') {
      state.scaleX = Number(value);
      state.hasScale = true;
      state.transformTouched = true;
      return;
    }
    if (prop === 'scaleY') {
      state.scaleY = Number(value);
      state.hasScale = true;
      state.transformTouched = true;
      return;
    }
    if (prop === 'rotation') {
      state.rotation = Number(value);
      state.hasRotation = true;
      state.transformTouched = true;
      return;
    }
    state.styles[prop] = value;
    state.styleTouched[prop] = true;
  }

  function applyVarsToState(state, baseline, target, mode, fromVars, toVars, eased, isActive) {
    var source = mode === 'from' ? fromVars : toVars;
    var keys = Object.keys(source);
    for (var i = 0; i < keys.length; i++) {
      var prop = keys[i];
      if (prop === 'attr' && state.isDom && source.attr && typeof source.attr === 'object') {
        var attrObj = source.attr;
        var attrKeys = Object.keys(attrObj);
        for (var j = 0; j < attrKeys.length; j++) {
          var ak = attrKeys[j];
          ensureBaselineProp(baseline, target, 'attr', ak);
          var curAttr = state.attrs[ak];
          var curNum =
            typeof curAttr === 'number'
              ? curAttr
              : curAttr !== null && curAttr !== undefined && curAttr !== ''
                ? parseFloat(curAttr)
                : readNumericAttr(target, ak);
          var toAttr = attrObj[ak];
          var fromAttr;
          if (mode === 'set') {
            state.attrs[ak] = toAttr;
            state.attrTouched[ak] = true;
            continue;
          }
          if (mode === 'fromTo' && fromVars && fromVars.attr && ak in fromVars.attr) {
            fromAttr = fromVars.attr[ak];
          } else if (mode === 'from') {
            fromAttr = toAttr;
            toAttr = Number.isFinite(curNum) ? curNum : 0;
          } else {
            fromAttr = Number.isFinite(curNum) ? curNum : 0;
          }
          var valAttr =
            typeof fromAttr === 'number' && typeof toAttr === 'number'
              ? fromAttr + (toAttr - fromAttr) * eased
              : eased >= 1
                ? toAttr
                : fromAttr;
          state.attrs[ak] = valAttr;
          state.attrTouched[ak] = true;
        }
        continue;
      }

      ensureBaselineProp(baseline, target, prop);
      if (mode === 'set') {
        setStateProp(state, prop, toVars[prop], isActive);
        continue;
      }

      var fromVal;
      var toVal;
      if (mode === 'fromTo') {
        fromVal = fromVars && prop in fromVars ? fromVars[prop] : getCurrentProp(state, baseline, target, prop);
        toVal = toVars[prop];
      } else if (mode === 'from') {
        fromVal = fromVars[prop];
        toVal = getCurrentProp(state, baseline, target, prop);
      } else {
        fromVal = getCurrentProp(state, baseline, target, prop);
        toVal = toVars[prop];
      }

      var nextVal = lerpValue(fromVal, toVal, eased);
      setStateProp(state, prop, nextVal, isActive);
    }
  }

  function flushState(target, baseline, state, prevObjectMutated) {
    if (baseline.isDom) {
      if (state.opacityTouched) {
        target.style.opacity = fmt(state.opacity);
      } else {
        target.style.opacity = baseline.baseOpacityStyle;
      }

      if (state.visibilityTouched) {
        target.style.visibility = state.visibility;
      } else {
        target.style.visibility = baseline.baseVisibilityStyle;
      }

      if (state.displayTouched) {
        target.style.display = state.display;
      } else {
        target.style.display = baseline.baseDisplayStyle;
      }

      if (state.transformTouched) {
        var parts = [];
        if (state.hasTranslate) {
          parts.push('translate3d(' + fmt(state.x) + 'px,' + fmt(state.y) + 'px,0px)');
        }
        if (state.hasRotation) {
          parts.push('rotate(' + fmt(state.rotation) + 'deg)');
        }
        if (state.hasScale) {
          parts.push(
            state.scaleX === state.scaleY
              ? 'scale(' + fmt(state.scaleX) + ')'
              : 'scale(' + fmt(state.scaleX) + ',' + fmt(state.scaleY) + ')',
          );
        }
        target.style.transform = parts.length > 0 ? parts.join(' ') : baseline.baseTransform;
      } else {
        target.style.transform = baseline.baseTransform;
      }

      var attrKeys = Object.keys(baseline.attrs);
      for (var i = 0; i < attrKeys.length; i++) {
        var ak = attrKeys[i];
        if (state.attrTouched[ak]) {
          var v = state.attrs[ak];
          target.setAttribute(ak, typeof v === 'number' ? fmt(v) : String(v));
        } else if (baseline.attrs[ak] === null) {
          target.removeAttribute(ak);
        } else {
          target.setAttribute(ak, baseline.attrs[ak]);
        }
      }

      var styleKeys = Object.keys(baseline.styles);
      for (var j = 0; j < styleKeys.length; j++) {
        var sk = styleKeys[j];
        if (state.styleTouched[sk]) {
          var sv = state.styles[sk];
          target.style[sk] = typeof sv === 'number' ? fmt(sv) : String(sv);
        } else {
          target.style[sk] = baseline.styles[sk];
        }
      }
      return;
    }

    var propKeys = Object.keys(baseline.props);
    for (var k = 0; k < propKeys.length; k++) {
      var pk = propKeys[k];
      if (state.touched[pk] || state.active[pk]) {
        target[pk] = state.props[pk];
        prevObjectMutated[pk] = true;
      } else if (prevObjectMutated[pk]) {
        target[pk] = baseline.props[pk];
        prevObjectMutated[pk] = false;
      }
    }
  }

  function computeProgress(tween, t) {
    var elapsed = t - tween.start;
    if (elapsed < 0) return -1;
    if (tween.duration <= 0) return 1;
    if (elapsed >= tween.totalDuration) return 1;
    if (tween.repeat > 0) {
      var cycleSpan = tween.duration + tween.repeatDelay;
      var cycleIndex =
        cycleSpan > 0 ? Math.min(tween.repeat, Math.floor((elapsed + 1e-9) / cycleSpan)) : 0;
      var inCycle = Math.max(0, elapsed - cycleIndex * cycleSpan);
      return clamp01(inCycle / tween.duration);
    }
    return clamp01(elapsed / tween.duration);
  }

  function createTimeline(options) {
    var opts = options && typeof options === 'object' ? options : {};
    var _paused = opts.paused === true;
    var _time = 0;
    var _duration = 0;
    var _timeScale = 1;
    var _tweens = [];
    var _sortedTweens = null;
    var _nextOrder = 0;
    var _targets = [];
    var _baselines = new Map();
    var _objectMutated = new Map();

    function trackTarget(target) {
      var baseline = _baselines.get(target);
      if (!baseline) {
        baseline = isDomElement(target)
          ? captureDomBaseline(target)
          : { isDom: false, props: Object.create(null) };
        _baselines.set(target, baseline);
        _targets.push(target);
        if (!baseline.isDom) {
          _objectMutated.set(target, Object.create(null));
        }
      }
      return baseline;
    }

    function resolvePosition(position) {
      if (typeof position === 'number' && Number.isFinite(position)) {
        return Math.max(0, position);
      }
      if (typeof position === 'string') {
        var rel = /^([+-])=(\d*\.?\d+)$/.exec(position.trim());
        if (rel) {
          var delta = parseFloat(rel[2]);
          return Math.max(0, _duration + (rel[1] === '-' ? -delta : delta));
        }
        var num = parseFloat(position);
        if (Number.isFinite(num)) return Math.max(0, num);
      }
      return _duration;
    }

    function addTween(mode, targetSpec, fromVars, toVars, position) {
      var varsForMeta = mode === 'from' ? fromVars || {} : toVars || {};
      var dur =
        mode === 'set'
          ? 0
          : typeof varsForMeta.duration === 'number' && Number.isFinite(varsForMeta.duration)
            ? Math.max(0, varsForMeta.duration)
            : 0.5;
      var repeat =
        typeof varsForMeta.repeat === 'number' && Number.isFinite(varsForMeta.repeat)
          ? Math.max(0, Math.floor(varsForMeta.repeat))
          : 0;
      var repeatDelay =
        typeof varsForMeta.repeatDelay === 'number' && Number.isFinite(varsForMeta.repeatDelay)
          ? Math.max(0, varsForMeta.repeatDelay)
          : 0;
      var start = resolvePosition(position);
      var totalDur = dur > 0 ? dur * (repeat + 1) + repeatDelay * repeat : 0;
      var end = start + totalDur;
      if (end > _duration) _duration = end;

      var resolvedTargets = resolveTargets(targetSpec);
      var cleanFrom = fromVars ? copyPropVars(fromVars) : null;
      var cleanTo = toVars ? copyPropVars(toVars) : {};
      var immediateRender =
        varsForMeta.immediateRender !== undefined
          ? Boolean(varsForMeta.immediateRender)
          : mode === 'fromTo' || mode === 'from';

      for (var i = 0; i < resolvedTargets.length; i++) {
        var target = resolvedTargets[i];
        var baseline = trackTarget(target);
        var propSource = mode === 'from' ? cleanFrom : cleanTo;
        if (propSource) {
          var keys = Object.keys(propSource);
          for (var j = 0; j < keys.length; j++) {
            var k = keys[j];
            if (k === 'attr' && propSource.attr && typeof propSource.attr === 'object') {
              var aKeys = Object.keys(propSource.attr);
              for (var a = 0; a < aKeys.length; a++) {
                ensureBaselineProp(baseline, target, 'attr', aKeys[a]);
              }
            } else {
              ensureBaselineProp(baseline, target, k);
            }
          }
        }
      }

      var tween = {
        mode: mode,
        targetSpec: targetSpec,
        resolvedTargets: resolvedTargets,
        fromVars: cleanFrom,
        toVars: cleanTo,
        start: start,
        duration: dur,
        totalDuration: totalDur,
        repeat: repeat,
        repeatDelay: repeatDelay,
        ease: resolveEase(varsForMeta.ease),
        immediateRender: immediateRender,
        order: _nextOrder++,
        child: null,
      };

      var childHandle = {
        parent: tl,
        vars: Object.assign({}, varsForMeta),
        startTime: function () {
          return tween.start;
        },
        duration: function () {
          return tween.duration;
        },
        totalDuration: function () {
          return tween.totalDuration;
        },
        timeScale: function () {
          return 1;
        },
        targets: function () {
          return tween.resolvedTargets.length > 0
            ? tween.resolvedTargets.slice()
            : resolveTargets(tween.targetSpec);
        },
      };
      tween.child = childHandle;

      _tweens.push(tween);
      _sortedTweens = null;

      if (immediateRender && cleanFrom && resolvedTargets.length > 0) {
        applyImmediateFrom(tween);
      }

      return tl;
    }

    function applyImmediateFrom(tween) {
      for (var i = 0; i < tween.resolvedTargets.length; i++) {
        var target = tween.resolvedTargets[i];
        var baseline = _baselines.get(target);
        if (!baseline) continue;
        // Only apply immediate fromVars if no earlier tween already targets this element.
        var hasEarlier = false;
        for (var j = 0; j < _tweens.length - 1; j++) {
          var prev = _tweens[j];
          if (prev.resolvedTargets.indexOf(target) >= 0) {
            hasEarlier = true;
            break;
          }
        }
        if (hasEarlier) continue;
        var state = createFreshState(baseline);
        applyVarsToState(state, baseline, target, 'fromTo', tween.fromVars, tween.toVars, 0, false);
        flushState(target, baseline, state, _objectMutated.get(target));
      }
    }

    function getSortedTweens() {
      if (!_sortedTweens) {
        _sortedTweens = _tweens.slice().sort(function (a, b) {
          return a.start !== b.start ? a.start - b.start : a.order - b.order;
        });
      }
      return _sortedTweens;
    }

    function renderAt(rawTime) {
      var targetTime = Number.isFinite(rawTime) ? rawTime : 0;
      if (targetTime < 0) targetTime = 0;
      if (targetTime > _duration) targetTime = _duration;
      // Update current time before flushing so property setters read the new clock.
      _time = targetTime;

      var sorted = getSortedTweens();
      var stateMap = new Map();
      for (var i = 0; i < _targets.length; i++) {
        var tObj = _targets[i];
        stateMap.set(tObj, createFreshState(_baselines.get(tObj)));
      }

      // First pass: apply immediateRender fromVars for the earliest fromTo/from
      // tween on each untouched target/property when seeking before its start.
      var initializedProps = new Map();
      for (var p = 0; p < sorted.length; p++) {
        var tw = sorted[p];
        if (!tw.immediateRender || !tw.fromVars || targetTime >= tw.start) continue;
        var targets = tw.resolvedTargets.length > 0 ? tw.resolvedTargets : resolveTargets(tw.targetSpec);
        for (var ti = 0; ti < targets.length; ti++) {
          var target = targets[ti];
          var baseline = trackTarget(target);
          var state = stateMap.get(target);
          if (!state) {
            state = createFreshState(baseline);
            stateMap.set(target, state);
          }
          var seen = initializedProps.get(target);
          if (!seen) {
            seen = Object.create(null);
            initializedProps.set(target, seen);
          }
          var filteredFrom = {};
          var filteredTo = {};
          var fromKeys = Object.keys(tw.fromVars);
          var hasAny = false;
          for (var fk = 0; fk < fromKeys.length; fk++) {
            var key = fromKeys[fk];
            if (seen[key]) continue;
            seen[key] = true;
            filteredFrom[key] = tw.fromVars[key];
            filteredTo[key] = tw.toVars && key in tw.toVars ? tw.toVars[key] : tw.fromVars[key];
            hasAny = true;
          }
          if (hasAny) {
            applyVarsToState(state, baseline, target, 'fromTo', filteredFrom, filteredTo, 0, false);
          }
        }
      }

      // Second pass: replay every started tween chronologically.
      for (var q = 0; q < sorted.length; q++) {
        var tween = sorted[q];
        if (targetTime < tween.start) continue;
        var progress = computeProgress(tween, targetTime);
        if (progress < 0) continue;
        var eased = tween.duration > 0 ? tween.ease(progress) : 1;
        var isActive = targetTime >= tween.start && targetTime <= tween.start + tween.totalDuration;
        var tList =
          tween.resolvedTargets.length > 0
            ? tween.resolvedTargets
            : resolveTargets(tween.targetSpec);
        for (var k = 0; k < tList.length; k++) {
          var tgt = tList[k];
          var base = trackTarget(tgt);
          var st = stateMap.get(tgt);
          if (!st) {
            st = createFreshState(base);
            stateMap.set(tgt, st);
          }
          applyVarsToState(st, base, tgt, tween.mode, tween.fromVars, tween.toVars, eased, isActive);
        }
      }

      for (var f = 0; f < _targets.length; f++) {
        var finalTarget = _targets[f];
        var finalBaseline = _baselines.get(finalTarget);
        var finalState = stateMap.get(finalTarget);
        if (finalBaseline && finalState) {
          flushState(finalTarget, finalBaseline, finalState, _objectMutated.get(finalTarget));
        }
      }

      return tl;
    }

    var tl = {
      to: function (target, toVars, position) {
        return addTween('to', target, null, toVars, position);
      },
      from: function (target, fromVars, position) {
        return addTween('from', target, fromVars, null, position);
      },
      fromTo: function (target, fromVars, toVars, position) {
        return addTween('fromTo', target, fromVars, toVars, position);
      },
      set: function (target, vars, position) {
        return addTween('set', target, null, vars, position);
      },
      seek: function (time) {
        return renderAt(Number(time));
      },
      time: function (time) {
        if (arguments.length === 0) return _time;
        return renderAt(Number(time));
      },
      totalTime: function (time) {
        if (arguments.length === 0) return _time;
        return renderAt(Number(time));
      },
      progress: function (p) {
        if (arguments.length === 0) return _duration > 0 ? _time / _duration : 0;
        return renderAt(clamp01(Number(p)) * _duration);
      },
      pause: function (time) {
        _paused = true;
        if (typeof time === 'number') renderAt(time);
        return tl;
      },
      play: function (time) {
        _paused = false;
        if (typeof time === 'number') renderAt(time);
        return tl;
      },
      paused: function (value) {
        if (arguments.length === 0) return _paused;
        _paused = Boolean(value);
        return tl;
      },
      timeScale: function (scale) {
        if (arguments.length === 0) return _timeScale;
        var parsed = Number(scale);
        if (Number.isFinite(parsed) && parsed > 0) _timeScale = parsed;
        return tl;
      },
      duration: function () {
        return _duration;
      },
      totalDuration: function () {
        return _duration;
      },
      getChildren: function (_nested, tweens) {
        if (tweens === false) return [];
        var out = [];
        for (var i = 0; i < _tweens.length; i++) {
          out.push(_tweens[i].child);
        }
        return out;
      },
      kill: function () {
        _paused = true;
        _tweens.length = 0;
        _sortedTweens = null;
        return tl;
      },
    };

    return tl;
  }

  global.__openmaicTimeline = {
    timeline: createTimeline,
  };
})(typeof window !== 'undefined' ? window : globalThis);
`;
