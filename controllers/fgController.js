const FG = require("../models/FG");
const RawMaterial = require("../models/RawMaterial");
const { generateBulkFgSkuCodes } = require("../utils/codeGenerator");
const { resolveUOM, resolveLocation } = require("../utils/resolve");
const { calculate } = require("../utils/materialCalculation");

const fs = require("fs");

const attachOverrideAudit = (rows = [], userId) => rows.map((row) => {
  const hasOverride = row.consumptionOverride !== "" && row.consumptionOverride !== null && row.consumptionOverride !== undefined;
  return hasOverride ? { ...row, consumptionOverrideBy: userId, consumptionOverrideAt: new Date() } : row;
});

const number = (value) => Number(value) || 0;
const calculationFieldsFrom = (rm) => ({
  calculationProfile: rm.calculationProfile || "auto",
  rollWidthInch: number(rm.rollWidthInch || rm.panno || rm.pvcRollSizeInch),
  rollLengthMtr: number(rm.rollLengthMtr || rm.pvcLengthMtr || rm.baseQty),
  thicknessMm: number(rm.thicknessMm || rm.pvcRollWidthMm),
  foldFactor: number(rm.foldFactor) || 0.5,
  weightFactor: number(rm.weightFactor) || 0.00068,
  rollWeightKg: number(rm.rollWeightKg),
  quality: rm.quality || "",
  packSizePcs: number(rm.packSizePcs || rm.pkgQty),
  consumptionUOM: rm.consumptionUOM || "",
  purchaseUOMName: rm.purchaseUOM?.unitName || "",
});

const calculateFgTotals = (fg, materialCost) => {
  const overheadPercent = ["rejection", "QC", "machineMaintainance", "materialHandling", "packaging", "shipping", "companyOverHead", "indirectExpense"]
    .reduce((sum, key) => sum + number(fg[key]), 0);
  const overheadAmount = materialCost * overheadPercent / 100;
  const fixedCost = ["thread", "stitching", "printing", "others"].reduce((sum, key) => sum + number(fg[key]), 0);
  const unitRate = materialCost + overheadAmount + fixedCost;
  return {
    materialCost,
    overheadAmount,
    subtotalBeforeProfit: unitRate,
    unitRate,
    unitB2BRate: unitRate * (1 + number(fg.B2B) / 100),
    unitD2CRate: unitRate * (1 + number(fg.D2C) / 100),
    totalRate: unitRate,
    totalB2BRate: unitRate * (1 + number(fg.B2B) / 100),
    totalD2CRate: unitRate * (1 + number(fg.D2C) / 100),
  };
};

const recalculateFgMaterials = async (fg, userId) => {
  const rmRows = await Promise.all((fg.rm || []).map(async (row) => {
    const rm = await RawMaterial.findById(row.rmid).populate("purchaseUOM").lean();
    if (!rm) return row;
    const item = {
      ...row,
      ...calculationFieldsFrom(rm),
      category: row.category || rm.itemCategory,
      itemName: rm.itemName,
      itemRate: number(rm.rate),
      baseQty: number(rm.baseQty) || 1,
    };
    const result = calculate(item);
    const divisor = result.profile === "zipper"
      ? number(item.rollLengthMtr) || 1
      : result.profile === "slider"
        ? number(item.packSizePcs) || 1
        : number(item.baseQty) || 1;
    item.rate = result.profile === "direct" ? number(row.rate) : result.finalQty / divisor * number(rm.rate);
    return item;
  }));
  const auditedRm = attachOverrideAudit(rmRows, userId);
  const auditedSfg = attachOverrideAudit(fg.sfg || [], userId);
  const materialCost = [...auditedRm, ...auditedSfg].reduce((sum, row) => sum + number(row.rate), 0);
  return { ...fg, rm: auditedRm, sfg: auditedSfg, ...calculateFgTotals(fg, materialCost) };
};

// start implementing populate location logic, in all controller

exports.getAllFGs = async (req, res) => {
  try {
    const { page = 1, limit = "", search = "" } = req.query;
    const skip = (Number(page) - 1) * Number(limit);

    const searchFilter = search
      ? {
          $or: [
            { itemName: { $regex: search, $options: "i" } },
            { skuCode: { $regex: search, $options: "i" } },
            { description: { $regex: search, $options: "i" } },
          ],
        }
      : {};

    const total = await FG.countDocuments(searchFilter);

    const fgs = await FG.find(searchFilter)
      .populate({
        path: "rm.rmid",
        select:
          "skuCode itemName description itemCategory panno type hsnOrSac stockUOM qualityInspectionNeeded location",
        populate: [
          {
            path: "stockUOM",
            model: "UOM",
            select: "unitName",
          },
          {
            path: "location",
            model: "Location",
            select: "locationId",
          },
        ],
      })
      .populate({
        path: "sfg.sfgid",
        select:
          "skuCode itemName description hsnOrSac qualityInspectionNeeded location type moq UOM rm sfg location",
        populate: [
          {
            path: "UOM",
            select: "unitName",
          },
          {
            path: "location",
            model: "Location",
            select: "locationId",
          },
          {
            path: "rm.rmid",
            select:
              "skuCode itemName description itemCategory  panno hsnOrSac type location qualityInspectionNeeded stockUOM",
            populate: [
              {
                path: "stockUOM",
                select: "unitName",
              },
              {
                path: "location",
                model: "Location",
                select: "locationId",
              },
            ],
          },
          {
            path: "sfg.sfgid",
            select:
              "skuCode itemName description itemCategory hsnOrSac qualityInspectionNeeded location type moq UOM rm",
            populate: [
              {
                path: "UOM",
                select: "unitName",
              },
              {
                path: "location",
                model: "Location",
                select: "locationId",
              },
              {
                path: "rm.rmid",
                select:
                  "skuCode itemName description panno itemCategory hsnOrSac type location qualityInspectionNeeded stockUOM",
                populate: [
                  {
                    path: "stockUOM",
                    select: "unitName",
                  },
                  {
                    path: "location",
                    model: "Location",
                    select: "locationId",
                  },
                ],
              },
            ],
          },
        ],
      })
      .populate({
        path: "UOM",
        select: "unitName",
      })
      .populate({
        path: "location",
        select: "locationId",
      })
      .populate("createdBy", "fullName userType")
      .sort({ updatedAt: -1, _id: -1 })
      .skip(skip)
      .limit(Number(limit));

    // Format for frontend
    const formatted = fgs.map((fg) => ({
      id: fg._id,
      skuCode: fg.skuCode,
      itemName: fg.itemName,
      description: fg.description,
      hsnOrSac: fg.hsnOrSac,
      qualityInspectionNeeded: fg.qualityInspectionNeeded,
      location: fg.location?.locationId || null,
      gst: fg.gst,
      type: fg.type,
      status: fg.status,
      height: fg.height,
      width: fg.width,
      depth: fg.depth,
      createdAt: fg.createdAt,
      updatedAt: fg.updatedAt,
      uom: fg.UOM?.unitName || null,
      stitching: fg.stitching,
      thread: fg.thread,
      printing: fg.printing,
      others: fg.others,
      B2B: fg.B2B,
      D2C: fg.D2C,
      rejection: fg.rejection,
      QC: fg.QC,
      machineMaintainance: fg.machineMaintainance,
      materialHandling: fg.materialHandling,
      packaging: fg.packaging,
      shipping: fg.shipping,
      companyOverHead: fg.companyOverHead,
      indirectExpense: fg.indirectExpense,
      unitRate: fg.unitRate,
      unitB2BRate: fg.unitB2BRate,
      unitD2CRate: fg.unitD2CRate,
      materialCost: fg.materialCost,
      overheadAmount: fg.overheadAmount,
      subtotalBeforeProfit: fg.subtotalBeforeProfit,
      createdAt: fg.createdAt,
      updatedAt: fg.updatedAt,
      isSample: fg.isSample,
      createdBy: {
        id: fg.createdBy?._id,
        fullName: fg.createdBy?.fullName,
        userType: fg.createdBy?.userType,
      },
      files: fg.file || [],
      printingFile: fg.printingFile || [],
      rm: fg.rm.map((r) => ({
        id: r.rmid?._id || r.rmid,
        skuCode: r.rmid?.skuCode,
        itemName: r.rmid?.itemName,
        description: r.rmid?.description,
        hsnOrSac: r.rmid?.hsnOrSac,
        type: r.rmid?.type,
        location: r.rmid?.location?.locationId || null,
        qualityInspectionNeeded: r.rmid?.qualityInspectionNeeded,
        stockUOM: r.rmid?.stockUOM?.unitName || null,
        partName: r.partName,
        height: r.height,
        width: r.width,
        // depth: r.depth,
        qty: r.qty,
        grams: r.grams,
        rate: r.rate,
        sqInchRate: r.sqInchRate,
        category: r.rmid?.itemCategory || r.category,
        itemRate: r.itemRate,
        baseQty: r.baseQty,
        panno: r.rmid?.panno,
        isPrint: r.isPrint,
        isPasting: r.isPasting,
        cuttingType: r.cuttingType,
        // depth: r.depth,
      })),
      sfg: fg.sfg.map((sfgRef) => {
        const sfg = sfgRef.sfgid || {};
        return {
          id: sfg._id,
          skuCode: sfg.skuCode,
          itemName: sfg.itemName,
          description: sfg.description,
          hsnOrSac: sfg.hsnOrSac,
          location: sfg.location?.locationId || null,
          type: sfg.type,
          moq: sfg.moq,
          uom: sfg.UOM?.unitName || null,
          qualityInspectionNeeded: sfg.qualityInspectionNeeded,
          partName: sfg.partName,
          height: sfg.height,
          width: sfg.width,
          // depth: s.depth,
          qty: sfg.qty,
          grams: sfg.grams,
          rate: sfg.rate,
          sqInchRate: sfg.sqInchRate,
          category: sfg.category,
          itemRate: sfg.itemRate,
          baseQty: sfg.baseQty,
          isPrint: sfg.isPrint,
          isPasting: sfg.isPasting,
          cuttingType: sfg.cuttingType,
          // depth: sfgRef.depth,
          rm: (sfg.rm || []).map((r) => ({
            id: r.rmid?._id || r.rmid,
            skuCode: r.rmid?.skuCode,
            itemName: r.rmid?.itemName,
            description: r.rmid?.description,
            hsnOrSac: r.rmid?.hsnOrSac,
            type: r.rmid?.type,
            location: r.rmid?.location?.locationId || null,
            qualityInspectionNeeded: r.rmid?.qualityInspectionNeeded,
            stockUOM: r.rmid?.stockUOM?.unitName || null,
            partName: r.partName,
            height: r.height,
            width: r.width,
            // depth: r.depth,
            qty: r.qty,
            grams: r.grams,
            rate: r.rate,
            sqInchRate: r.sqInchRate,
            category: r.rmid?.itemCategory || r.category,
            itemRate: r.itemRate,
            baseQty: r.baseQty,
            panno: r.rmid?.panno,
            isPrint: r.isPrint,
            isPasting: r.isPasting,
            cuttingType: r.cuttingType,
            // depth: r.depth,
          })),
          sfg: (sfg.sfg || []).map((nested) => {
            const nestedSFG = nested.sfgid || {};
            return {
              id: nestedSFG._id,
              skuCode: nestedSFG.skuCode,
              itemName: nestedSFG.itemName,
              description: nestedSFG.description,
              hsnOrSac: nestedSFG.hsnOrSac,
              location: nestedSFG.location?.locationId || null,
              type: nestedSFG.type,
              moq: nestedSFG.moq,
              uom: nestedSFG.UOM?.unitName || null,
              qualityInspectionNeeded: nestedSFG.qualityInspectionNeeded,
              partName: nestedSFG.partName,
              height: nestedSFG.height,
              width: nestedSFG.width,
              // depth: s.depth,
              qty: nestedSFG.qty,
              grams: nestedSFG.grams,
              rate: nestedSFG.rate,
              sqInchRate: nestedSFG.sqInchRate,
              category: nestedSFG.category,
              itemRate: nestedSFG.itemRate,
              baseQty: nestedSFG.baseQty,
              isPrint: nestedSFG.isPrint,
              isPasting: nestedSFG.isPasting,
              cuttingType: nestedSFG.cuttingType,
              // depth: nested.depth,
              rm: (nestedSFG.rm || []).map((r) => ({
                id: r.rmid?._id || r.rmid,
                skuCode: r.rmid?.skuCode,
                itemName: r.rmid?.itemName,
                description: r.rmid?.description,
                hsnOrSac: r.rmid?.hsnOrSac,
                type: r.rmid?.type,
                location: r.rmid?.location?.locationId || null,
                qualityInspectionNeeded: r.rmid?.qualityInspectionNeeded,
                stockUOM: r.rmid?.stockUOM?.unitName || null,
                partName: r.partName,
                height: r.height,
                width: r.width,
                // depth: r.depth,
                qty: r.qty,
                grams: r.grams,
                rate: r.rate,
                sqInchRate: r.sqInchRate,
                category: r.rmid?.itemCategory || r.category,
                itemRate: r.itemRate,
                baseQty: r.baseQty,
                panno: r.rmid?.panno,
                isPrint: r.isPrint,
                isPasting: r.isPasting,
                cuttingType: r.cuttingType,
                // depth: r.depth,
              })),
            };
          }),
        };
      }),
    }));

    return res.status(200).json({
      status: 200,
      message: "Fetched FGs successfully",
      totalResults: total,
      totalPages: Math.ceil(total / limit) || 1,
      currentPage: Number(page),
      limit: Number(limit),
      data: formatted,
    });
  } catch (err) {
    console.error("Get FG error:", err);
    return res.status(500).json({
      status: 500,
      message: "Failed to fetch FGs",
      error: err.message,
    });
  }
};
exports.getAllDeletedFGs = async (req, res) => {
  try {
    const { page = 1, limit = "", search = "" } = req.query;
    const skip = (Number(page) - 1) * Number(limit);

    const searchFilter = search
      ? {
          $or: [
            { itemName: { $regex: search, $options: "i" } },
            { skuCode: { $regex: search, $options: "i" } },
            { description: { $regex: search, $options: "i" } },
          ],
        }
      : {};

    const total = await FG.findDeleted(searchFilter).countDocuments();

    const fgs = await FG.findDeleted(searchFilter)
      .populate({
        path: "rm.rmid",
        select:
          "skuCode itemName description itemCategory panno type hsnOrSac stockUOM qualityInspectionNeeded location",
        populate: [
          {
            path: "stockUOM",
            model: "UOM",
            select: "unitName",
          },
          {
            path: "location",
            model: "Location",
            select: "locationId",
          },
        ],
      })
      .populate({
        path: "sfg.sfgid",
        select:
          "skuCode itemName description hsnOrSac qualityInspectionNeeded location type moq UOM rm sfg location",
        populate: [
          {
            path: "UOM",
            select: "unitName",
          },
          {
            path: "location",
            model: "Location",
            select: "locationId",
          },
          {
            path: "rm.rmid",
            select:
              "skuCode itemName description itemCategory  panno hsnOrSac type location qualityInspectionNeeded stockUOM",
            populate: [
              {
                path: "stockUOM",
                select: "unitName",
              },
              {
                path: "location",
                model: "Location",
                select: "locationId",
              },
            ],
          },
          {
            path: "sfg.sfgid",
            select:
              "skuCode itemName description itemCategory hsnOrSac qualityInspectionNeeded location type moq UOM rm",
            populate: [
              {
                path: "UOM",
                select: "unitName",
              },
              {
                path: "location",
                model: "Location",
                select: "locationId",
              },
              {
                path: "rm.rmid",
                select:
                  "skuCode itemName description panno itemCategory hsnOrSac type location qualityInspectionNeeded stockUOM",
                populate: [
                  {
                    path: "stockUOM",
                    select: "unitName",
                  },
                  {
                    path: "location",
                    model: "Location",
                    select: "locationId",
                  },
                ],
              },
            ],
          },
        ],
      })
      .populate({
        path: "UOM",
        select: "unitName",
      })
      .populate({
        path: "location",
        select: "locationId",
      })
      .populate("createdBy", "fullName userType")
      .sort({ updatedAt: -1, _id: -1 })
      .skip(skip)
      .limit(Number(limit));

    // Format for frontend
    const formatted = fgs.map((fg) => ({
      id: fg._id,
      skuCode: fg.skuCode,
      itemName: fg.itemName,
      description: fg.description,
      hsnOrSac: fg.hsnOrSac,
      qualityInspectionNeeded: fg.qualityInspectionNeeded,
      location: fg.location?.locationId || null,
      gst: fg.gst,
      type: fg.type,
      status: fg.status,
      height: fg.height,
      width: fg.width,
      depth: fg.depth,
      createdAt: fg.createdAt,
      updatedAt: fg.updatedAt,
      uom: fg.UOM?.unitName || null,
      stitching: fg.stitching,
      thread: fg.thread,
      printing: fg.printing,
      others: fg.others,
      B2B: fg.B2B,
      D2C: fg.D2C,
      rejection: fg.rejection,
      QC: fg.QC,
      machineMaintainance: fg.machineMaintainance,
      materialHandling: fg.materialHandling,
      packaging: fg.packaging,
      shipping: fg.shipping,
      companyOverHead: fg.companyOverHead,
      indirectExpense: fg.indirectExpense,
      unitRate: fg.unitRate,
      unitB2BRate: fg.unitB2BRate,
      unitD2CRate: fg.unitD2CRate,
      materialCost: fg.materialCost,
      overheadAmount: fg.overheadAmount,
      subtotalBeforeProfit: fg.subtotalBeforeProfit,
      createdAt: fg.createdAt,
      updatedAt: fg.updatedAt,
      isSample: fg.isSample,
      createdBy: {
        id: fg.createdBy?._id,
        fullName: fg.createdBy?.fullName,
        userType: fg.createdBy?.userType,
      },
      files: fg.file || [],
      printingFile: fg.printingFile || [],
      rm: fg.rm.map((r) => ({
        id: r.rmid?._id || r.rmid,
        skuCode: r.rmid?.skuCode,
        itemName: r.rmid?.itemName,
        description: r.rmid?.description,
        hsnOrSac: r.rmid?.hsnOrSac,
        type: r.rmid?.type,
        location: r.rmid?.location?.locationId || null,
        qualityInspectionNeeded: r.rmid?.qualityInspectionNeeded,
        stockUOM: r.rmid?.stockUOM?.unitName || null,
        partName: r.partName,
        height: r.height,
        width: r.width,
        // depth: r.depth,
        qty: r.qty,
        grams: r.grams,
        rate: r.rate,
        sqInchRate: r.sqInchRate,
        category: r.rmid?.itemCategory || r.category,
        itemRate: r.itemRate,
        baseQty: r.baseQty,
        panno: r.rmid?.panno,
        isPrint: r.isPrint,
        isPasting: r.isPasting,
        cuttingType: r.cuttingType,
        // depth: r.depth,
      })),
      sfg: fg.sfg.map((sfgRef) => {
        const sfg = sfgRef.sfgid || {};
        return {
          id: sfg._id,
          skuCode: sfg.skuCode,
          itemName: sfg.itemName,
          description: sfg.description,
          hsnOrSac: sfg.hsnOrSac,
          location: sfg.location?.locationId || null,
          type: sfg.type,
          moq: sfg.moq,
          uom: sfg.UOM?.unitName || null,
          qualityInspectionNeeded: sfg.qualityInspectionNeeded,
          partName: sfg.partName,
          height: sfg.height,
          width: sfg.width,
          // depth: s.depth,
          qty: sfg.qty,
          grams: sfg.grams,
          rate: sfg.rate,
          sqInchRate: sfg.sqInchRate,
          category: sfg.category,
          itemRate: sfg.itemRate,
          baseQty: sfg.baseQty,
          isPrint: sfg.isPrint,
          isPasting: sfg.isPasting,
          cuttingType: sfg.cuttingType,
          // depth: sfgRef.depth,
          rm: (sfg.rm || []).map((r) => ({
            id: r.rmid?._id || r.rmid,
            skuCode: r.rmid?.skuCode,
            itemName: r.rmid?.itemName,
            description: r.rmid?.description,
            hsnOrSac: r.rmid?.hsnOrSac,
            type: r.rmid?.type,
            location: r.rmid?.location?.locationId || null,
            qualityInspectionNeeded: r.rmid?.qualityInspectionNeeded,
            stockUOM: r.rmid?.stockUOM?.unitName || null,
            partName: r.partName,
            height: r.height,
            width: r.width,
            // depth: r.depth,
            qty: r.qty,
            grams: r.grams,
            rate: r.rate,
            sqInchRate: r.sqInchRate,
            category: r.rmid?.itemCategory || r.category,
            itemRate: r.itemRate,
            baseQty: r.baseQty,
            panno: r.rmid?.panno,
            isPrint: r.isPrint,
            isPasting: r.isPasting,
            cuttingType: r.cuttingType,
            // depth: r.depth,
          })),
          sfg: (sfg.sfg || []).map((nested) => {
            const nestedSFG = nested.sfgid || {};
            return {
              id: nestedSFG._id,
              skuCode: nestedSFG.skuCode,
              itemName: nestedSFG.itemName,
              description: nestedSFG.description,
              hsnOrSac: nestedSFG.hsnOrSac,
              location: nestedSFG.location?.locationId || null,
              type: nestedSFG.type,
              moq: nestedSFG.moq,
              uom: nestedSFG.UOM?.unitName || null,
              qualityInspectionNeeded: nestedSFG.qualityInspectionNeeded,
              partName: nestedSFG.partName,
              height: nestedSFG.height,
              width: nestedSFG.width,
              // depth: s.depth,
              qty: nestedSFG.qty,
              grams: nestedSFG.grams,
              rate: nestedSFG.rate,
              sqInchRate: nestedSFG.sqInchRate,
              category: nestedSFG.category,
              itemRate: nestedSFG.itemRate,
              baseQty: nestedSFG.baseQty,
              isPrint: nestedSFG.isPrint,
              isPasting: nestedSFG.isPasting,
              cuttingType: nestedSFG.cuttingType,
              // depth: nested.depth,
              rm: (nestedSFG.rm || []).map((r) => ({
                id: r.rmid?._id || r.rmid,
                skuCode: r.rmid?.skuCode,
                itemName: r.rmid?.itemName,
                description: r.rmid?.description,
                hsnOrSac: r.rmid?.hsnOrSac,
                type: r.rmid?.type,
                location: r.rmid?.location?.locationId || null,
                qualityInspectionNeeded: r.rmid?.qualityInspectionNeeded,
                stockUOM: r.rmid?.stockUOM?.unitName || null,
                partName: r.partName,
                height: r.height,
                width: r.width,
                // depth: r.depth,
                qty: r.qty,
                grams: r.grams,
                rate: r.rate,
                sqInchRate: r.sqInchRate,
                category: r.rmid?.itemCategory || r.category,
                itemRate: r.itemRate,
                baseQty: r.baseQty,
                panno: r.rmid?.panno,
                isPrint: r.isPrint,
                isPasting: r.isPasting,
                cuttingType: r.cuttingType,
                // depth: r.depth,
              })),
            };
          }),
        };
      }),
    }));

    return res.status(200).json({
      status: 200,
      message: "Fetched FGs successfully",
      totalResults: total,
      totalPages: Math.ceil(total / limit) || 1,
      currentPage: Number(page),
      limit: Number(limit),
      data: formatted,
    });
  } catch (err) {
    console.error("Get FG error:", err);
    return res.status(500).json({
      status: 500,
      message: "Failed to fetch FGs",
      error: err.message,
    });
  }
};

exports.addMultipleFGs = async (req, res) => {
  try {
    const fgs = JSON.parse(req.body.fgs);

    console.log("fgs", fgs);

    if (!Array.isArray(fgs) || fgs.length === 0) {
      return res.status(400).json({
        status: 400,
        message: "Request body must be a non-empty array.",
      });
    }

    console.log("add fgs", fgs[0].rm, fgs[0].sfg);

    const fileMap = {};
    const printingFileMap = {};

    // Map files by index from filename convention
    req.files?.files?.forEach((file) => {
      const match = file.originalname.match(/__index_(\d+)__/);
      if (!match) return;
      const index = parseInt(match[1], 10);
      const cleanedFileName = file.originalname.replace(/__index_\d+__/, "");
      const protocol =
        process.env.NODE_ENV === "production" ? "https" : req.protocol;
      const fileUrl = `${protocol}://${req.get("host")}/uploads/${
        req.uploadType
      }/${file.filename}`;

      if (!fileMap[index]) fileMap[index] = [];
      fileMap[index].push({
        fileName: cleanedFileName,
        fileUrl: fileUrl,
      });
    });
    req.files?.printingFiles?.forEach((file) => {
      const match = file.originalname.match(/__index_(\d+)__/);
      if (!match) return;
      const index = parseInt(match[1], 10);
      const cleanedFileName = file.originalname.replace(/__index_\d+__/, "");
      const protocol =
        process.env.NODE_ENV === "production" ? "https" : req.protocol;
      const fileUrl = `${protocol}://${req.get("host")}/uploads/${
        req.uploadType
      }/${file.filename}`;

      if (!printingFileMap[index]) printingFileMap[index] = [];
      printingFileMap[index].push({
        fileName: cleanedFileName,
        fileUrl: fileUrl,
      });
    });

    console.log("print file map", printingFileMap);

    // const skuCodes = await generateBulkFgSkuCodes(fgs.length);

    const mappedFGs = await Promise.all(
      fgs.map(async (fg, index) => {
        const uom = await resolveUOM(fg.UOM);
        const loc = await resolveLocation(fg.location);
        const recalculated = await recalculateFgMaterials(fg, req.user._id);
        return {
          ...recalculated,
          ...fg,
          rm: recalculated.rm,
          sfg: recalculated.sfg,
          ...calculateFgTotals(recalculated, recalculated.materialCost),
          // skuCode: skuCodes[index],
          createdBy: req.user._id,
          UOM: uom,
          location: loc,
          file: fileMap[index] || [],
          printingFile: printingFileMap[index] || [],
        };
      })
    );

    // STEP 2: Check for existing SKUs in DB
    const skuCodes = mappedFGs.map((fg) => fg.skuCode);
    const regexSKUs = mappedFGs.map((fg) => new RegExp(`^${fg.skuCode}$`, "i"));
    const existingFGs = await FG.find(
      { skuCode: { $in: regexSKUs } },
      { skuCode: 1 }
    );

    if (existingFGs.length > 0) {
      const duplicates = existingFGs.map((fg) => fg.skuCode);
      return res.status(409).json({
        status: 409,
        message: `Duplicate SKU(s) found: ${duplicates.join(", ")}`,
      });
    }

    // STEP 3: Check for duplicates within the same upload
    const seen = new Set();
    const hasInBatchDuplicates = skuCodes.some(
      (code) => seen.size === seen.add(code).size
    );
    if (hasInBatchDuplicates) {
      return res.status(409).json({
        status: 409,
        message: "Duplicate SKU(s) found in the same upload batch.",
      });
    }

    // console.log("mapped", mappedFGs[0].rm, mappedFGs[0].sfg);

    const inserted = await FG.insertMany(mappedFGs, { ordered: false });

    console.log("inserted", inserted);

    res.status(201).json({
      status: 201,
      message: "FGs added successfully.",
      insertedCount: inserted.length,
      data: inserted,
    });
  } catch (err) {
    console.error("Bulk FG insert error:", err);
    res.status(500).json({
      status: 500,
      message: "Bulk insert failed.",
      error: err.message,
    });
  }
};

exports.updateFG = async (req, res) => {
  try {
    const { id } = req.params;
    const updates = await recalculateFgMaterials(req.body, req.user._id);

    const updated = await FG.findByIdAndUpdate(id, updates, {
      new: true,
      runValidators: true,
    });

    if (!updated) {
      return res.status(404).json({ status: 404, message: "FG not found" });
    }

    return res.status(200).json({
      status: 200,
      message: "FG updated successfully",
      data: updated,
    });
  } catch (err) {
    console.error("Update FG error:", err);
    return res.status(500).json({
      status: 500,
      message: "Update failed",
      error: err.message,
    });
  }
};

exports.updateFGWithFiles = async (req, res) => {
  try {
    const parsed = JSON.parse(req.body.data);
    const {
      deletedFiles = [],
      deletedPrintingFiles = [],
      ...updateFields
    } = parsed;

    const fg = await FG.findById(req.params.id);
    if (!fg) return res.status(404).json({ message: "FG not found" });

    // Remove deleted files
    fg.file = fg.file.filter(
      (file) => !deletedFiles.includes(file._id?.toString())
    );
    fg.printingFile = fg.printingFile.filter(
      (file) => !deletedPrintingFiles.includes(file._id?.toString())
    );

    // Handle new uploads
    if (req.files?.files?.length) {
      const uploadedFiles = req.files?.files?.map((file) => {
        const protocol =
          process.env.NODE_ENV === "production" ? "https" : req.protocol;
        const fileUrl = `${protocol}://${req.get("host")}/uploads/${
          req.uploadType
        }/${file.filename}`;
        const cleanedFileName = file.originalname.replace(/__index_\d+__/, ""); // optional cleanup

        return {
          fileName: cleanedFileName,
          fileUrl,
        };
      });

      fg.file.push(...uploadedFiles);
    }
    if (req.files?.printingFiles?.length) {
      const uploadedPrintingFiles = req.files?.printingFiles?.map((file) => {
        const protocol =
          process.env.NODE_ENV === "production" ? "https" : req.protocol;
        const fileUrl = `${protocol}://${req.get("host")}/uploads/${
          req.uploadType
        }/${file.filename}`;
        const cleanedFileName = file.originalname.replace(/__index_\d+__/, ""); // optional cleanup

        return {
          fileName: cleanedFileName,
          fileUrl,
        };
        s;
      });

      fg.printingFile.push(...uploadedPrintingFiles);
    }

    const resolvedUOM = await resolveUOM(updateFields.UOM);
    const location = await resolveLocation(updateFields.location);
    updateFields.UOM = resolvedUOM;
    updateFields.location = location;
    updateFields.createdBy = req.user._id;
    const recalculated = await recalculateFgMaterials(updateFields, req.user._id);
    updateFields.rm = recalculated.rm;
    updateFields.sfg = recalculated.sfg;
    Object.assign(updateFields, calculateFgTotals(recalculated, recalculated.materialCost));
    Object.assign(fg, updateFields);
    await fg.save();

    res.status(200).json({
      status: 200,
      message: "FG updated successfully",
      data: fg,
    });
  } catch (err) {
    console.error("Update FG error:", err);
    res.status(500).json({ message: "Update failed", error: err.message });
  }
};

exports.deleteFG = async (req, res) => {
  try {
    const { id } = req.params;
    const deleted = await FG.delete({ _id: id });

    if (!deleted) {
      return res.status(404).json({ status: 404, message: "FG not found" });
    }

    return res.status(200).json({
      status: 200,
      message: "FG deleted successfully",
      data: deleted,
    });
  } catch (err) {
    console.error("Delete FG error:", err);
    return res.status(500).json({
      status: 500,
      message: "Delete failed",
      error: err.message,
    });
  }
};

exports.deleteFGPermanently = async (req, res) => {
  try {
    const ids = req.body.ids || (req.params.id ? [req.params.id] : []);

    if (!ids.length)
      return res.status(400).json({ status: 400, message: "No IDs provided" });

    // Check if they exist (including soft deleted)
    const items = await FG.findWithDeleted({ _id: { $in: ids } });

    if (items.length === 0)
      return res.status(404).json({ status: 404, message: "No items found" });

    // Hard delete
    await FG.deleteMany({ _id: { $in: ids } });

    res.status(200).json({
      status: 200,
      message: `${ids.length} FG(s) permanently deleted`,
      deletedCount: ids.length,
    });
  } catch (err) {
    res.status(500).json({ status: 500, message: err.message });
  }
};

exports.restoreFG = async (req, res) => {
  try {
    const ids = req.body.ids;
  

    const result = await FG.restore({
      _id: { $in: ids },
    });

    await FG.updateMany(
      { _id: { $in: ids } },
      { $set: { deleted: false, deletedAt: null } }
    );

    res.json({
      status: 200,
      message: "FG(s) restored successfully",
    });
  } catch (error) {
    res.status(500).json({ status: 500, message: error.message });
  }
};
