require("dotenv").config();
const mongoose = require("mongoose");
const RawMaterial = require("../models/RawMaterial");
const Sample = require("../models/Sample");
const BOM = require("../models/BOM");
const FG = require("../models/FG");
require("../models/UOM");
const { calculate, buildConsumptionTable, resolveProfile } = require("../utils/materialCalculation");

const APPLY = process.argv.includes("--apply");
const number = (value) => Number(value) || 0;

const calculateTotals = (record, materialCost) => {
  const orderQty = Math.max(number(record.orderQty), 1);
  const unitMaterialCost = materialCost / orderQty;
  const overheadPercent = ["rejection", "QC", "machineMaintainance", "materialHandling", "packaging", "shipping", "companyOverHead", "indirectExpense"].reduce((sum, key) => sum + number(record[key]), 0);
  const overheadAmount = unitMaterialCost * overheadPercent / 100;
  const fixed = ["thread", "stitching", "printing", "others"].reduce((sum, key) => sum + number(record[key]), 0);
  const unitRate = unitMaterialCost + overheadAmount + fixed;
  const unitB2BRate = unitRate * (1 + number(record.B2B) / 100);
  const unitD2CRate = unitRate * (1 + number(record.D2C) / 100);
  return { materialCost: unitMaterialCost, overheadAmount, subtotalBeforeProfit: unitRate, unitRate, unitB2BRate, unitD2CRate, totalRate: unitRate * orderQty, totalB2BRate: unitB2BRate * orderQty, totalD2CRate: unitD2CRate * orderQty };
};

const autoProfile = (rm) => {
  const profile = resolveProfile(rm);
  return {
    calculationProfile: profile,
    rollWidthInch: number(rm.rollWidthInch || rm.panno || rm.pvcRollSizeInch),
    rollLengthMtr: number(rm.rollLengthMtr || rm.pvcLengthMtr || rm.baseQty),
    thicknessMm: number(rm.thicknessMm || rm.pvcRollWidthMm),
    foldFactor: number(rm.foldFactor) || 0.5,
    weightFactor: number(rm.weightFactor) || 0.00068,
    rollWeightKg: number(rm.rollWeightKg),
    packSizePcs: number(rm.packSizePcs || rm.pkgQty),
  };
};

const enrichAndRate = async (details) => {
  const enriched = [];
  for (const detail of details || []) {
    const rawId = detail.itemId || detail.rmid;
    const rm = rawId ? await RawMaterial.findById(rawId).populate("purchaseUOM").lean() : null;
    if (!rm) { enriched.push(detail.toObject ? detail.toObject() : detail); continue; }
    const item = { ...(detail.toObject ? detail.toObject() : detail), ...autoProfile(rm), itemName: rm.itemName, skuCode: rm.skuCode, category: detail.category || rm.itemCategory, itemRate: rm.rate, baseQty: rm.baseQty, purchaseUOMName: rm.purchaseUOM?.unitName || "" };
    const result = calculate(item);
    const divisor = result.profile === "zipper" ? number(item.rollLengthMtr) || 1 : result.profile === "slider" ? number(item.packSizePcs) || 1 : number(item.baseQty) || 1;
    item.rate = result.profile === "direct" ? number(item.rate) : result.finalQty / divisor * number(rm.rate);
    enriched.push(item);
  }
  return enriched;
};

const recalculateModel = async (Model, label) => {
  const records = await Model.find({ deleted: { $ne: true } });
  let changed = 0;
  for (const record of records) {
    const details = await enrichAndRate(record.productDetails || []);
    const consumptionTable = buildConsumptionTable(details);
    const totals = calculateTotals(record, details.reduce((sum, item) => sum + number(item.rate), 0));
    if (APPLY) await Model.updateOne({ _id: record._id }, { $set: { productDetails: details, consumptionTable, ...totals } });
    if (Model === Sample && record.product?.pId && APPLY) {
      await FG.updateOne({ _id: record.product.pId }, { $set: { unitRate: totals.unitRate, unitB2BRate: totals.unitB2BRate, unitD2CRate: totals.unitD2CRate, totalRate: totals.totalRate, totalB2BRate: totals.totalB2BRate, totalD2CRate: totals.totalD2CRate, materialCost: totals.materialCost, overheadAmount: totals.overheadAmount, subtotalBeforeProfit: totals.subtotalBeforeProfit } });
    }
    changed += 1;
  }
  console.log(`${label}: ${changed} ${APPLY ? "updated" : "would update"}`);
};

const recalculateFGs = async () => {
  const records = await FG.find({ deleted: { $ne: true } });
  let changed = 0;
  for (const record of records) {
    const rm = await enrichAndRate(record.rm || []);
    const sfg = (record.sfg || []).map((item) => item.toObject ? item.toObject() : item);
    const materialCost = [...rm, ...sfg].reduce((sum, item) => sum + number(item.rate), 0);
    const totals = calculateTotals({ ...record.toObject(), orderQty: 1 }, materialCost);
    if (APPLY) await FG.updateOne({ _id: record._id }, { $set: { rm, ...totals } });
    changed += 1;
  }
  console.log(`FGs: ${changed} ${APPLY ? "updated" : "would update"}`);
};

(async () => {
  await mongoose.connect(process.env.MONGO_URI);
  const raws = await RawMaterial.find({ deleted: { $ne: true } });
  for (const rm of raws) if (APPLY) await RawMaterial.updateOne({ _id: rm._id }, { $set: autoProfile(rm.toObject()) });
  console.log(`Raw materials: ${raws.length} ${APPLY ? "profiled" : "would profile"}`);
  await recalculateModel(Sample, "Samples");
  await recalculateModel(BOM, "BOMs");
  await recalculateFGs();
  await mongoose.disconnect();
})().catch(async (error) => { console.error(error); await mongoose.disconnect().catch(() => {}); process.exit(1); });
