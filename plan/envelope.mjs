import { backingSize, fitCrop, focusCrop } from './layout.mjs';

function candidateEstimate(variant, slot, backing) {
  const crop = focusCrop(variant.width, variant.height, backing.width, backing.height, slot.asset.focus);
  const keepsFocus = crop !== null;
  const size = crop ?? fitCrop(variant.width, variant.height, backing.width, backing.height);
  const fraction = size.w * size.h / (variant.width * variant.height);
  const coversTarget = size.w + 1e-3 >= backing.width && size.h + 1e-3 >= backing.height;
  return {
    width: variant.width,
    height: variant.height,
    wireBody: variant.bytes,
    sourcePixels: variant.width * variant.height,
    retainedFraction: fraction,
    sampling: Math.min(size.w / backing.width, size.h / backing.height),
    coversTarget,
    keepsFocus,
    usable: keepsFocus && coversTarget
  };
}

export function slotEnvelope(slot, density) {
  const backing = slot.backing ?? backingSize(slot, density);
  const candidates = slot.asset.variants.map(variant => candidateEstimate(variant, slot, backing));
  const nominal = candidates.find(candidate => candidate.usable) ?? null;
  return {
    key: slot.key,
    label: slot.label,
    scene: slot.asset.name,
    required: slot.required,
    cssWidth: slot.w,
    cssHeight: slot.h,
    backing,
    candidates,
    nominal
  };
}

function combine(choices, from) {
  if (from === choices.length) {
    return [{ bytes: 0, pixels: 0, covers: true, widths: [] }];
  }
  const tails = combine(choices, from + 1);
  return choices[from].flatMap(candidate => tails.map(tail => ({
    bytes: candidate.wireBody + tail.bytes,
    pixels: candidate.sourcePixels + tail.pixels,
    covers: candidate.usable && tail.covers,
    widths: [candidate.width, ...tail.widths]
  })));
}

function compareBody(a, b) {
  return a.bytes - b.bytes || a.pixels - b.pixels;
}

export function editionEnvelope(plan) {
  const slots = plan.slots.map(slot => slotEnvelope(slot, plan.density));
  const required = slots.filter(slot => slot.required);
  const combinations = combine(required.map(slot => slot.candidates), 0).sort(compareBody);
  const backingPixels = slots.reduce((n, slot) => n + slot.backing.width * slot.backing.height, 0);
  const sufficient = combinations.find(combo => combo.covers);
  return {
    slots,
    minimum: combinations[0],
    sufficient: sufficient ?? null,
    backingPixels,
    requiredKeys: required.map(slot => slot.key)
  };
}

export function compareAgainstEnvelope(slot, selected) {
  if (!selected || !slot.nominal) return null;
  const used = slot.candidates.find(candidate => candidate.width === selected.width);
  if (!used) return null;
  return {
    bodyDelta: used.wireBody - slot.nominal.wireBody,
    sourceDelta: used.sourcePixels - slot.nominal.sourcePixels,
    sampleRatio: used.sampling,
    croppedPercent: (1 - used.retainedFraction) * 100,
    servesTarget: used.coversTarget
  };
}
