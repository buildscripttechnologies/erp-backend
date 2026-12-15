const INCHES_PER_METER = 39;
const TUBING_FOLD_FACTOR = 0.5;
const TUBING_WEIGHT_FACTOR = 0.00068;

const number = (value) => Number.isFinite(Number(value)) ? Number(value) : 0;
const normalized = (value) => String(value || "").trim().toLowerCase();

const resolveProfile = (item = {}) => {
  if (item.calculationProfile && item.calculationProfile !== "auto") return item.calculationProfile;
  const text = `${normalized(item.category || item.itemCategory)} ${normalized(item.itemName)}`;
  if (text.includes("tubing") || (text.includes("pvc") && (item.rollWidthInch || item.pvcRollSizeInch))) return "tubing";
  if (text.includes("niwar") || text.includes("nivar") || text.includes("webbing")) return "niwar";
  if (text.includes("cord") || text.includes("vayer") || text.includes("wire") || text.includes("rope")) return "cord";
  if (text.includes("zip")) return "zipper";
  if (text.includes("slider")) return "slider";
  if (["fabric", "lining", "eva"].some((value) => text.includes(value))) return "fabric";
  return "direct";
};

const calculate = (item = {}) => {
  const profile = resolveProfile(item);
  const qty = number(item.qty);
  const width = number(item.width);
  const height = number(item.height);
  const rollWidthInch = number(item.rollWidthInch || item.panno || item.pvcRollSizeInch);
  const rollLengthMtr = number(item.rollLengthMtr || item.pvcLengthMtr || item.baseQty);
  const thicknessMm = number(item.thicknessMm || item.pvcRollWidthMm);
  const rollWeightKg = number(item.rollWeightKg);
  const packSizePcs = number(item.packSizePcs || item.pkgQty || item.baseQty);
  const purchaseUOMName = item.purchaseUOMName || "";
  let calculatedQty = qty;
  let unit = item.consumptionUOM || "PCS";

  if (profile === "fabric") { calculatedQty = rollWidthInch ? width * height * qty / rollWidthInch / INCHES_PER_METER : 0; unit = "MTR"; }
  else if (profile === "zipper") { calculatedQty = width / INCHES_PER_METER * qty; unit = "MTR"; }
  else if (profile === "slider") { calculatedQty = qty; unit = "PCS"; }
  else if (profile === "tubing") {
    calculatedQty = width / INCHES_PER_METER * rollWidthInch * number(item.foldFactor || TUBING_FOLD_FACTOR) * thicknessMm * number(item.weightFactor || TUBING_WEIGHT_FACTOR) * qty;
    unit = "KG";
  } else if (profile === "niwar" || profile === "cord") {
    const meters = profile === "cord" ? width / INCHES_PER_METER * qty : width * qty;
    if (normalized(purchaseUOMName).includes("kg") && rollLengthMtr) { calculatedQty = meters / rollLengthMtr * rollWeightKg; unit = "KG"; }
    else { calculatedQty = meters; unit = "MTR"; }
  }

  const hasOverride = item.consumptionOverride !== "" && item.consumptionOverride !== null && item.consumptionOverride !== undefined && Number.isFinite(Number(item.consumptionOverride));
  const finalQty = hasOverride ? number(item.consumptionOverride) : calculatedQty;
  let purchaseRequirement = finalQty;
  let purchaseUnit = purchaseUOMName || unit;
  if (profile === "zipper" && rollLengthMtr) { purchaseRequirement = Math.ceil(finalQty / rollLengthMtr); purchaseUnit = "ROLL"; }
  if (profile === "slider" && packSizePcs && ["packet", "pkt"].some((name) => normalized(purchaseUnit).includes(name))) { purchaseRequirement = Math.ceil(finalQty / packSizePcs); purchaseUnit = "PKT"; }
  return { profile, calculatedQty, finalQty, unit, purchaseRequirement, purchaseUnit, isOverridden: hasOverride, overrideReason: item.consumptionOverrideReason || "" };
};

const buildConsumptionTable = (details = [], userId) => details.map((item, index) => {
  const result = calculate(item);
  const now = result.isOverridden ? new Date() : undefined;
  return {
    rowKey: item._id || item.rowKey || `${item.skuCode || "item"}-${index + 1}`,
    skuCode: item.skuCode || "", itemName: item.itemName || "N/A", partName: item.partName || "", category: normalized(item.category),
    ...result,
    overriddenQty: result.isOverridden ? result.finalQty : null,
    qty: result.unit === "KG" ? "N/A" : `${result.finalQty.toFixed(3)} ${result.unit.toLowerCase()}`,
    weight: result.unit === "KG" ? `${result.finalQty.toFixed(3)} kg` : "N/A",
    overrideBy: result.isOverridden ? userId : undefined,
    overrideAt: now,
  };
});

module.exports = { calculate, buildConsumptionTable, resolveProfile, INCHES_PER_METER, TUBING_FOLD_FACTOR, TUBING_WEIGHT_FACTOR };
