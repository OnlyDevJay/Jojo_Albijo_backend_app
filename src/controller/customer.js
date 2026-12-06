import mongoose from "mongoose";
import Customer from "../models/customer.js";
import Sale from "../models/sale.js";
import { Product } from "../models/product.js";
import ExcelJS from "exceljs/dist/exceljs.js";
import PaymentLedger from "../models/paymentLedger.js";
import { Expense } from "../models/Expense.js";
import { logAudit } from "../utils/audit.js";
import { sendUniversalMail } from "../utils/mailServices.js";
import Company from "../models/company.js";
import CompanyConfig from "../models/companyConfig.js";

/**
 * Helper to safely extract and validate authorization context
 */
const getAuthContext = (req) => {
  const companyId = req.user?.company;
  const inputer = req.user?._id || req.user?.id;

  if (!companyId || !inputer) return null;

  return {
    companyId,
    inputer,
    companyObjId: mongoose.Types.ObjectId.isValid(companyId)
      ? new mongoose.Types.ObjectId(companyId)
      : companyId,
  };
};

/**
 * 1. POST /api/sales/sync
 * Syncs offline/bulk transactions: Creates/Updates Customer and saves individual Sales
 */

export const syncCustomers = async (req, res) => {
  try {
    const auth = getAuthContext(req);
    if (!auth) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized: Missing company & inputer context.",
      });
    }
    const { companyId, inputer } = auth;
    const { customers } = req.body;

    if (!customers || !Array.isArray(customers) || customers.length === 0) {
      return res.status(400).json({
        success: false,
        message: "No customer records provided for sync.",
      });
    }

    // 1. Gather all product ObjectIDs for a single DB batch query
    const productIds = [];
    customers.forEach((c) => {
      (c.items || []).forEach((item) => {
        let rawId = item.id || item.product || item._id;
        if (rawId) {
          const cleanId = rawId.toString().split("-")[0];
          productIds.push(cleanId);
        }
      });
    });

    const [dbProducts, config] = await Promise.all([
      Product.find({
        _id: { $in: productIds },
        companyId,
      }),
      CompanyConfig.findOne({ company: companyId }),
    ]);

    const taxRate = Number(config?.taxRate) || 0;
    const productMap = new Map(dbProducts.map((p) => [p._id.toString(), p]));

    const stockUpdates = [];
    const createdSales = [];

    for (const c of customers) {
      if (!c.fullName || !c.phone) {
        throw new Error(`Missing required contact info for customer entry.`);
      }

      let calculatedSubtotal = 0;
      const saleItems = [];
      const customerItems = [];
      const itemSummaries = [];

      for (const item of c.items || []) {
        let rawId = item.id || item.product || item._id;
        const productId = rawId?.toString().split("-")[0];
        const dbProduct = productMap.get(productId);

        if (!dbProduct) {
          throw new Error(`Product not found in database for ID: ${productId}`);
        }

        const qty = parseInt(item.qty, 10) || 1;
        const isPackSale = item.saleType === "Pack";

        let unitPrice = 0;
        let unitCost = 0;
        let unitsToDeduct = 0;
        let packsSold = 0;
        let singlesSold = 0;

        if (isPackSale) {
          const hasValidDiscountThreshold =
            dbProduct.discountCount !== null &&
            dbProduct.discountCount !== undefined &&
            dbProduct.discountCount > 0;

          const qualifiesForBulkDiscount =
            hasValidDiscountThreshold &&
            qty >= dbProduct.discountCount &&
            Number(dbProduct.discountPackSellingPrice) > 0;

          if (qualifiesForBulkDiscount) {
            unitPrice = Number(dbProduct.discountPackSellingPrice);
            itemSummaries.push(
              `${qty}x ${dbProduct.name} (Pack - Bulk Discount)`,
            );
          } else {
            unitPrice = Number(
              dbProduct.packSellingPrice ||
                dbProduct.unitPrice * (dbProduct.unitsPerPack || 1),
            );
            itemSummaries.push(`${qty}x ${dbProduct.name} (Pack)`);
          }

          unitCost = Number(
            dbProduct.costPricePerPack ||
              dbProduct.costPrice * (dbProduct.unitsPerPack || 1),
          );
          unitsToDeduct = qty * (dbProduct.unitsPerPack || 1);
          packsSold = qty;
        } else {
          unitPrice = Number(dbProduct.unitPrice ?? item.unitPrice ?? 0);
          unitCost = Number(dbProduct.costPrice ?? item.unitCost ?? 0);
          unitsToDeduct = qty;
          singlesSold = qty;

          itemSummaries.push(`${qty}x ${dbProduct.name}`);
        }

        const itemSubtotal = unitPrice * qty;
        calculatedSubtotal += itemSubtotal;

        saleItems.push({
          product: dbProduct._id,
          name: dbProduct.name || item.name,
          qty: qty,
          packsSold: packsSold,
          singlesSold: singlesSold,
          unitPrice: unitPrice,
          unitCost: unitCost,
        });

        customerItems.push({
          product: dbProduct._id,
          name: dbProduct.name || item.name,
          qty,
          unitPrice,
        });

        stockUpdates.push({
          updateOne: {
            filter: { _id: dbProduct._id, companyId },
            update: { $inc: { stockQuantity: -Math.abs(unitsToDeduct) } },
          },
        });
      }

      // Compute Tax & Tax-Inclusive Grand Total
      const taxAmount = Number(
        ((calculatedSubtotal * taxRate) / 100).toFixed(2),
      );
      const calculatedTotalAmount = Number(
        (calculatedSubtotal + taxAmount).toFixed(2),
      );

      const amountPaidToday = parseFloat(c.amountSpent ?? c.amountPaid ?? 0);
      const rawBalance = calculatedTotalAmount - amountPaidToday;
      const amountOwe = rawBalance > 0.009 ? Number(rawBalance.toFixed(2)) : 0;

      let paymentStatus = "Paid";
      if (amountOwe > 0 && amountPaidToday > 0) {
        paymentStatus = "Partial";
      } else if (amountOwe > 0 && amountPaidToday === 0) {
        paymentStatus = "Unpaid";
      }

      const phoneTrimmed = c.phone.trim();
      let customerRecord = await Customer.findOne({
        phone: phoneTrimmed,
        companyId,
      });

      if (!customerRecord) {
        customerRecord = await Customer.create({
          companyId,
          inputer,
          fullName: c.fullName.trim(),
          phone: phoneTrimmed,
          email: c.email ? c.email.trim() : "",
          address: c.address ? c.address.trim() : "",
          customerType: c.customerType || "Walk-in",
          paymentMethod: c.paymentMethod || "Cash",
          totalAmount: calculatedTotalAmount,
          amountSpent: amountPaidToday,
          amountOwe: amountOwe,
          notes: c.notes ? c.notes.trim() : "",
          items: customerItems,
        });
      } else {
        if (c.email && c.email.trim() !== "") {
          customerRecord.email = c.email.trim();
        }
        if (c.address && c.address.trim() !== "") {
          customerRecord.address = c.address.trim();
        }
        customerRecord.totalAmount += calculatedTotalAmount;
        customerRecord.amountSpent += amountPaidToday;
        customerRecord.amountOwe += amountOwe;
        customerRecord.items.push(...customerItems);
        await customerRecord.save();
      }

      const newSale = await Sale.create({
        companyId,
        inputer,
        customer: customerRecord._id,
        items: saleItems,
        totalAmount: calculatedTotalAmount,
        amountPaid: amountPaidToday,
        amountOwe: amountOwe,
        totalCredit: amountOwe,
        paymentMethod: c.paymentMethod || "Cash",
        paymentStatus: paymentStatus,
        notes: c.notes ? c.notes.trim() : "",
      });

      createdSales.push(newSale);

      const basketSummaryText = itemSummaries.join(", ");

      await logAudit(
        inputer,
        "SERVE_CUSTOMER",
        customerRecord._id,
        "Customer",
        "Customer",
        companyId,
        "Successful",
        basketSummaryText,
      );
    }

    if (stockUpdates.length > 0) {
      await Product.bulkWrite(stockUpdates);
    }

    return res.status(201).json({
      success: true,
      message: `${createdSales.length} sales synced successfully.`,
      data: createdSales,
    });
  } catch (error) {
    console.error("Sync Error:", error);
    return res.status(400).json({
      success: false,
      message: error.message || "Failed to sync customer sales records.",
    });
  }
};

/**
 * 2. GET /api/sales
 * Paginated sales ledger querying the Sale model directly scoped by companyId
 */
export const getSalesLedger = async (req, res) => {
  try {
    const auth = getAuthContext(req);
    if (!auth) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized: Missing company & inputer context.",
      });
    }
    const { companyId, companyObjId } = auth;

    const page = parseInt(req.query.page, 10) || 1;
    const limit = parseInt(req.query.limit, 10) || 10;
    const search = req.query.search ? req.query.search.trim() : "";
    const debtStatus = req.query.status || "ALL"; // ALL, OWING, PAID
    const paymentMethod = req.query.paymentMethod || "ALL";
    const { startDate, endDate } = req.query;

    const skip = (page - 1) * limit;
    const query = { companyId };

    // 1. Payment Method Filter
    if (paymentMethod !== "ALL") {
      query.paymentMethod = paymentMethod;
    }

    // 2. Date Range Filter
    if (startDate || endDate) {
      query.createdAt = {};
      if (startDate) {
        query.createdAt.$gte = new Date(startDate);
      }
      if (endDate) {
        const end = new Date(endDate);
        end.setHours(23, 59, 59, 999);
        query.createdAt.$lte = end;
      }
    }

    // 3. Search Filter
    if (search) {
      const matchingCustomers = await Customer.find({
        companyId,
        $or: [
          { fullName: { $regex: search, $options: "i" } },
          { phone: { $regex: search, $options: "i" } },
        ],
      }).select("_id");

      const customerIds = matchingCustomers.map((c) => c._id);
      query.customer = { $in: customerIds };
    }

    // 4. Fetch Sales, Config, and Company in Parallel
    const [rawSales, aggregateMetrics, config, company] = await Promise.all([
      Sale.find(query)
        .populate("customer", "fullName phone customerType email address")
        .populate("items.product", "name price category")
        .sort({ createdAt: -1 }),

      Sale.aggregate([
        { $match: { ...query, companyId: companyObjId } },
        {
          $group: {
            _id: null,
            totalRevenue: { $sum: "$totalAmount" },
            totalCollected: { $sum: "$amountPaid" },
            totalOutstandingDebt: { $sum: "$amountOwe" },
          },
        },
      ]),

      CompanyConfig.findOne({ company: companyId }),
      Company.findById(companyId),
    ]);

    const taxRate = Number(config?.taxRate) || 0;
    const receiptMeta = {
      storeName: company?.name || "Our Store",
      taxRate,
      currency: config?.currency || "GHS (₵)",
      receiptMessage: config?.receiptMessage || "Thank you for buying from us",
    };

    // 5. Compute tax-inclusive totals & true owing status per sale
    const enrichedSales = rawSales.map((doc) => {
      const tx = doc.toObject();
      const subtotal = Number(tx.totalAmount) || 0;
      const taxAmount = (subtotal * taxRate) / 100;
      const grandTotal = subtotal + taxAmount;
      const amountPaid = Number(tx.amountPaid) || 0;

      const rawBalance =
        grandTotal - amountPaid > 0.009 ? grandTotal - amountPaid : 0;
      const isOwing = tx.paymentStatus !== "Paid" && rawBalance > 0;
      const effectiveAmountOwe = isOwing ? Number(rawBalance.toFixed(2)) : 0;
      const effectiveStatus = isOwing
        ? amountPaid > 0
          ? "Partially Paid"
          : "Unpaid"
        : "Paid";

      return {
        ...tx,
        subtotal,
        taxRate,
        taxAmount,
        grandTotal,
        isOwing,
        effectiveAmountOwe,
        effectiveStatus,
      };
    });

    // 6. Apply debtStatus filter against tax-aware owing status
    const filteredSales = enrichedSales.filter((tx) => {
      if (debtStatus === "OWING") return tx.isOwing;
      if (debtStatus === "PAID") return !tx.isOwing;
      return true;
    });

    const totalItems = filteredSales.length;
    const paginatedSales = filteredSales.slice(skip, skip + limit);

    const metrics = aggregateMetrics[0] || {
      totalRevenue: 0,
      totalCollected: 0,
      totalOutstandingDebt: 0,
    };

    return res.status(200).json({
      success: true,
      data: paginatedSales,
      receiptMeta,
      pagination: {
        totalItems,
        totalPages: Math.max(1, Math.ceil(totalItems / limit)),
        currentPage: page,
        limit,
      },
      metrics,
    });
  } catch (error) {
    console.error("Error fetching sales ledger:", error);
    return res
      .status(500)
      .json({ success: false, message: "Failed to retrieve sales ledger" });
  }
};

/**
 * 3. GET /api/sales/export
 * Generates Excel report from Sale collection scoped by companyId
 */
export const exportSalesToExcel = async (req, res) => {
  try {
    const auth = getAuthContext(req);
    if (!auth) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized: Missing company & inputer context.",
      });
    }
    const { companyId } = auth;

    const debtStatus = req.query.status || "ALL";
    const paymentMethod = req.query.paymentMethod || "ALL";

    const query = { companyId };
    if (debtStatus === "OWING") query.amountOwe = { $gt: 0 };
    if (debtStatus === "PAID") query.amountOwe = { $lte: 0 };
    if (paymentMethod !== "ALL") query.paymentMethod = paymentMethod;

    const sales = await Sale.find(query)
      .populate("customer", "fullName phone customerType")
      .populate("items.product", "name")
      .sort({ createdAt: -1 });

    const workbook = new ExcelJS.Workbook();
    const worksheet = workbook.addWorksheet("Sales Ledger");

    worksheet.columns = [
      { header: "Date & Time", key: "createdAt", width: 22 },
      { header: "Customer Name", key: "fullName", width: 24 },
      { header: "Phone Number", key: "phone", width: 16 },
      { header: "Payment Method", key: "paymentMethod", width: 18 },
      { header: "Items Bought", key: "itemsSummary", width: 35 },
      { header: "Total Bill", key: "totalAmount", width: 15 },
      { header: "Amount Paid", key: "amountPaid", width: 15 },
      { header: "Amount Owing", key: "amountOwe", width: 15 },
    ];

    const headerRow = worksheet.getRow(1);
    headerRow.font = { bold: true, color: { argb: "FFFFFF" } };
    headerRow.fill = {
      type: "pattern",
      pattern: "solid",
      fgColor: { argb: "107C41" },
    };

    sales.forEach((record) => {
      const itemsSummary = record.items
        .map(
          (item) =>
            `${item.name || item.product?.name || "Item"} (x${item.qty})`,
        )
        .join(", ");

      worksheet.addRow({
        createdAt: new Date(record.createdAt).toLocaleString(),
        fullName: record.customer?.fullName || "Walk-in Customer",
        phone: record.customer?.phone || "N/A",
        paymentMethod: record.paymentMethod,
        itemsSummary,
        totalAmount: (record.totalAmount || 0).toFixed(2),
        amountPaid: (record.amountPaid || 0).toFixed(2),
        amountOwe: (record.amountOwe || 0).toFixed(2),
      });
    });

    res.setHeader(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    );
    res.setHeader(
      "Content-Disposition",
      `attachment; filename=Sales_Ledger_${new Date().toISOString().slice(0, 10)}.xlsx`,
    );

    await workbook.xlsx.write(res);
    res.status(200).end();
  } catch (error) {
    console.error("Error exporting Excel file:", error);
    res
      .status(500)
      .json({ success: false, message: "Failed to export Excel report" });
  }
};

/**
 * 4. GET /api/sales/:id/receipt
 * Retrieves single Sale document by Sale ID scoped by companyId
 */
export const getSaleReceipt = async (req, res) => {
  try {
    const auth = getAuthContext(req);
    if (!auth) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized: Missing company & inputer context.",
      });
    }
    const { companyId } = auth;
    const { id } = req.params;

    const saleRecord = await Sale.findOne({ _id: id, companyId })
      .populate("customer", "fullName phone email address customerType")
      .populate("items.product", "name price category description");

    if (!saleRecord) {
      return res
        .status(404)
        .json({ success: false, message: "Receipt transaction not found" });
    }

    res.status(200).json({ success: true, data: saleRecord });
  } catch (error) {
    console.error("Error fetching receipt:", error);
    res
      .status(500)
      .json({ success: false, message: "Failed to load receipt details" });
  }
};

/**
 * 5. POST /api/sales/:id/pay-debt
 * Pays debt against a specific Sale transaction ID and updates Customer debt balance
 */
export const payDebt = async (req, res) => {
  try {
    const auth = getAuthContext(req);
    if (!auth) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized: Missing company & inputer context.",
      });
    }
    const { companyId, inputer } = auth;
    const { id } = req.params;
    const { paymentAmount, note } = req.body;

    const parsedAmount = parseFloat(paymentAmount);
    if (isNaN(parsedAmount) || parsedAmount <= 0) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid payment amount" });
    }

    const saleRecord = await Sale.findOne({ _id: id, companyId }).populate(
      "customer",
    );
    if (!saleRecord) {
      return res
        .status(404)
        .json({ success: false, message: "Sale transaction not found" });
    }

    if (saleRecord.amountOwe <= 0) {
      return res
        .status(400)
        .json({ success: false, message: "This bill has no outstanding debt" });
    }

    if (parsedAmount > saleRecord.amountOwe) {
      return res.status(400).json({
        success: false,
        message: `Payment amount exceeds remaining bill debt of ${saleRecord.amountOwe}`,
      });
    }

    // 1. Reduce debt on Sale
    saleRecord.amountPaid += parsedAmount;
    saleRecord.amountOwe = Math.max(0, saleRecord.amountOwe - parsedAmount);
    await saleRecord.save();

    // 2. Reduce debt on Customer record to maintain consistency across models
    const customerId = saleRecord.customer?._id || saleRecord.customer;
    if (customerId) {
      await Customer.updateOne(
        { _id: customerId, companyId },
        {
          $inc: {
            amountSpent: parsedAmount,
            amountOwe: -parsedAmount,
          },
        },
      );
    }

    // 3. Log in Payment Ledger with companyId and inputer
    const ledgerEntry = await PaymentLedger.create({
      companyId,
      inputer,
      customerId,
      amountPaid: parsedAmount,
      note: note || `Debt payment for Sale #${saleRecord._id}`,
      paymentDate: new Date(),
    });

    // 🔄 TRIGGER AUDIT LOG: Catching the full repayment event context
    await logAudit(
      inputer,
      "COLLECT_DEBT",
      customerId, // Points directly to the Customer's Object ID
      "Customer",
      "Customer",
      companyId,
      "Successful",
      `GH₵${parsedAmount.toFixed(2)}`, // Pass the amount collected into customDetails
    );

    return res.status(200).json({
      success: true,
      message: "Debt payment updated successfully",
      data: {
        sale: saleRecord,
        receipt: ledgerEntry,
      },
    });
  } catch (error) {
    console.error("Error logging debt payment:", error);

    const auth = getAuthContext(req);
    if (auth) {
      await logAudit(
        auth.inputer,
        "COLLECT_DEBT",
        null,
        "Customer",
        "Customer",
        auth.companyId,
        "Failed",
      );
    }

    return res.status(500).json({
      success: false,
      message: "Server error processing debt payment",
    });
  }
};

/**
 * 6. GET /api/sales/debtors
 * Gets all unpaid sales transactions scoped by companyId
 */
export const getDebtors = async (req, res) => {
  try {
    const auth = getAuthContext(req);
    if (!auth) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized: Missing company & inputer context.",
      });
    }
    const { companyId } = auth;

    const debtors = await Sale.find({ companyId, amountOwe: { $gt: 0 } })
      .populate("customer", "fullName phone customerType")
      .sort({ amountOwe: -1 });

    return res.status(200).json(debtors);
  } catch (error) {
    console.error("Error fetching debtors:", error);
    return res.status(500).json({
      message: "Server error fetching debtors",
      error: error.message,
    });
  }
};

/**
 * 7. GET /api/customer or /api/sales/customers
 * Returns directory of registered customers with aggregated sales totals scoped by companyId
 */
export const getAllCustomersSummary = async (req, res) => {
  try {
    const auth = getAuthContext(req);
    if (!auth) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized: Missing company & inputer context.",
      });
    }
    const { companyId, companyObjId } = auth;

    const search = req.query.search ? req.query.search.trim() : "";
    const matchStage = { companyId: companyObjId };

    if (search) {
      matchStage.$or = [
        { fullName: { $regex: search, $options: "i" } },
        { phone: { $regex: search, $options: "i" } },
      ];
    }

    const customers = await Customer.aggregate([
      { $match: matchStage },
      {
        $lookup: {
          from: "sales",
          let: { customerId: "$_id" },
          pipeline: [
            {
              $match: {
                $expr: {
                  $and: [
                    { $eq: ["$customer", "$$customerId"] },
                    { $eq: ["$companyId", companyObjId] },
                  ],
                },
              },
            },
          ],
          as: "salesHistory",
        },
      },
      {
        $project: {
          _id: 1,
          fullName: 1,
          phone: 1,
          email: 1,
          address: 1,
          customerType: 1,
          createdAt: 1,
          totalPurchases: { $size: "$salesHistory" },
          totalSpent: { $sum: "$salesHistory.totalAmount" },
          totalPaid: { $sum: "$salesHistory.amountPaid" },
          totalOwing: { $sum: "$salesHistory.amountOwe" },
          lastPurchaseDate: { $max: "$salesHistory.createdAt" },
        },
      },
      { $sort: { totalSpent: -1, createdAt: -1 } },
    ]);

    return res.status(200).json({
      success: true,
      count: customers.length,
      data: customers,
    });
  } catch (error) {
    console.error("Error fetching customers summary:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch customer summary list",
      error: error.message,
    });
  }
};

/**
 * 8. GET /api/customer/:id/history or /api/sales/customer/:id/history
 * Returns the full itemized purchase statement for a single customer scoped by companyId
 */
export const getCustomerShoppingHistory = async (req, res) => {
  try {
    const auth = getAuthContext(req);
    if (!auth) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized: Missing company & inputer context.",
      });
    }
    const { companyId } = auth;
    const { id } = req.params;

    const customerRecord = await Customer.findOne({ _id: id, companyId });
    if (!customerRecord) {
      return res.status(404).json({
        success: false,
        message: "Customer record not found",
      });
    }

    // Retrieve all sales linked to this customer and companyId
    const salesHistory = await Sale.find({ customer: id, companyId })
      .populate("items.product", "name price category")
      .sort({ createdAt: -1 });

    const summary = salesHistory.reduce(
      (acc, sale) => {
        acc.totalOrders += 1;
        acc.totalSpent += sale.totalAmount || 0;
        acc.totalPaid += sale.amountPaid || 0;
        acc.totalOwing += sale.amountOwe || 0;
        return acc;
      },
      { totalOrders: 0, totalSpent: 0, totalPaid: 0, totalOwing: 0 },
    );

    return res.status(200).json({
      success: true,
      customer: customerRecord,
      summary,
      history: salesHistory,
    });
  } catch (error) {
    console.error("Error fetching customer history:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to retrieve customer purchase history",
      error: error.message,
    });
  }
};

/**
 * 9. GET /api/financial/overview
 * Returns product performance, debtor credit accounts, expense totals scoped by companyId
 */

// =========================================================================
// 🛠️ HELPER 1: DATE RANGE BUILDER
// Converts raw text dates from the frontend (e.g., "2026-08-01") into
// standard JavaScript Date objects that MongoDB can query.
// =========================================================================
const getQueryDateRange = (startDate, endDate) => {
  const now = new Date();

  // If a start date exists, parse it. Otherwise, default to the 1st day of the current month.
  const start = startDate
    ? new Date(startDate)
    : new Date(now.getFullYear(), now.getMonth(), 1);

  // If an end date exists, parse it. Otherwise, default to right now.
  const end = endDate ? new Date(endDate) : new Date();

  // Set time to 23:59:59.999 PM so sales made on the last day are fully included.
  end.setHours(23, 59, 59, 999);

  // Return MongoDB query comparison object:
  // $gte = Greater Than or Equal to start date
  // $lte = Less Than or Equal to end date
  return { $gte: start, $lte: end };
};

// =========================================================================
// 🛠️ HELPER 2: CALCULATE PRODUCT REVENUE, COSTS & PROFIT MARGINS
// Aggregates sales data to calculate total revenue, item cost, and profit.
// =========================================================================
const calculateProductMetrics = async (companyId, dateQuery) => {
  return await Sale.aggregate([
    // STAGE 1: Filter sales matching this company ID within the date range
    { $match: { companyId, createdAt: dateQuery } },

    // STAGE 2: Unpack the items array so each item inside a sale becomes its own document
    { $unwind: "$items" },

    // STAGE 3: Group records by Product ID to combine matching sold items
    {
      $group: {
        _id: "$items.product",
        name: { $first: "$items.name" },
        category: { $first: { $ifNull: ["$items.category", "Any"] } },

        // Sum up metrics based on our actual stored database fields
        packsSold: { $sum: { $ifNull: ["$items.packsSold", 0] } },
        singlesSold: { $sum: { $ifNull: ["$items.singlesSold", 0] } },

        // Dynamic Revenue: Added up natively across all matched row items
        totalRevenue: {
          $sum: {
            $multiply: [
              { $ifNull: ["$items.unitPrice", 0] },
              { $ifNull: ["$items.qty", 0] },
            ],
          },
        },

        // Dynamic Cost: Added up natively across all matched row items
        totalCost: {
          $sum: {
            $multiply: [
              { $ifNull: ["$items.unitCost", 0] },
              { $ifNull: ["$items.qty", 0] },
            ],
          },
        },
      },
    },

    // STAGE 4: Reshape fields and compute net profit per product cleanly
    {
      $project: {
        id: "$_id",
        name: 1,
        category: 1,
        packsSold: 1,
        singlesSold: 1,
        totalRevenue: 1,
        totalCost: 1,
        profit: { $subtract: ["$totalRevenue", "$totalCost"] },
      },
    },
  ]);
};

// =========================================================================
// 🛠️ HELPER 3: CALCULATE OPERATIONAL OVERHEAD EXPENSES
// Sums up overhead operational expenses (rent, utilities, salaries).
// =========================================================================
const calculateTotalExpenses = async (companyId, dateQuery) => {
  try {
    const expenseData = await Expense.aggregate([
      // Filter expenses by company and date range
      { $match: { companyId, createdAt: dateQuery } },
      // Group all matching expenses together (_id: null) and sum up the 'amount' field
      { $group: { _id: null, total: { $sum: "$amount" } } },
    ]);
    // Return total sum if expense records exist; otherwise return 0
    return expenseData[0]?.total || 0;
  } catch (err) {
    return 0; // Fallback to 0 if an error occurs or no records exist
  }
};

// =========================================================================
// 🛠️ HELPER 4: FETCH ACTIVE DEBTORS
// Finds sales with unpaid balances and joins customer profile data.
// =========================================================================
const fetchActiveDebtors = async (companyId) => {
  return await Sale.aggregate([
    // STAGE 1: Filter active unpaid sales
    { $match: { companyId, amountOwe: { $gt: 0 } } },

    // STAGE 2: Group sales by Customer and sum financial totals
    {
      $group: {
        _id: "$customer",
        liveTotalOwed: { $sum: "$amountOwe" },
        liveTotalPaid: { $sum: "$amountPaid" },

        // 💡 SUM TOTAL CREDIT (with fallback for old sales created before this field existed)
        totalCredit: {
          $sum: {
            $ifNull: [
              "$totalCredit",
              { $add: ["$amountOwe", "$amountPaid"] }, // Fallback calculation for old sales
            ],
          },
        },
      },
    },

    // STAGE 3: Join customer details
    {
      $lookup: {
        from: "customers",
        localField: "_id",
        foreignField: "_id",
        as: "customerDetails",
      },
    },

    { $unwind: "$customerDetails" },
    { $sort: { liveTotalOwed: -1 } },
  ]);
};

// =========================================================================
// 🚀 MAIN CONTROLLER: GET FINANCIAL OVERVIEW
// Handles the incoming HTTP request and orchestrates helper tasks.
// =========================================================================
export const getFinancialOverview = async (req, res) => {
  try {
    // 1️⃣ AUTHENTICATION GATE
    // Retrieve authentication context attached to request headers
    const auth = getAuthContext(req);
    if (!auth) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized: Missing company context.",
      });
    }
    const { companyObjId } = auth;

    // 2️⃣ DATE QUERY CREATION
    // Construct MongoDB date range query using helper 1
    const dateQuery = getQueryDateRange(req.query.startDate, req.query.endDate);

    // 3️⃣ PARALLEL DATABASE EXECUTION
    // Promise.all runs these 3 independent database jobs simultaneously to speed up API response time
    const [productSales, operationalExpenses, activeDebtors] =
      await Promise.all([
        calculateProductMetrics(companyObjId, dateQuery),
        calculateTotalExpenses(companyObjId, dateQuery),
        fetchActiveDebtors(companyObjId),
      ]);

    // 4️⃣ FETCH PAYMENT LEDGER RECORDS
    // Extract debtor customer IDs into a flat array: ['id1', 'id2', ...]
    const debtorIds = activeDebtors.map((debtor) => debtor._id);

    // Query PaymentLedger for previous partial payments made by these debtors
    const allLedgerPayments = await PaymentLedger.find({
      companyId: companyObjId,
      customerId: { $in: debtorIds }, // $in checks if customerId matches any ID in debtorIds
    }).sort({ paymentDate: -1, createdAt: -1 }); // Order newest payments first

    // 5️⃣ GROUP PAYMENTS BY CUSTOMER ID
    // Reorganize payments into a key-value structure: { "customerId": [ payment1, payment2 ] }
    const paymentsByCustomer = {};
    allLedgerPayments.forEach((payment) => {
      const custId = payment.customerId.toString();
      if (!paymentsByCustomer[custId]) paymentsByCustomer[custId] = [];

      paymentsByCustomer[custId].push({
        id: payment._id,
        amountPaid: payment.amountPaid,
        paymentDate: payment.paymentDate || payment.createdAt,
        note: payment.note || "No note provided",
      });
    });

    // 6️⃣ ASSEMBLE CREDIT ACCOUNTS OBJECTS
    // Combine debtor profiles, calculated balances, and payment histories
    const creditAccounts = activeDebtors.map((debtor) => {
      const profile = debtor.customerDetails;
      const history = paymentsByCustomer[debtor._id.toString()] || [];

      return {
        id: profile._id,
        customerName: profile.fullName,
        phone: profile.phone,
        totalOwed: debtor.liveTotalOwed,
        amountPaid: debtor.liveTotalPaid,
        totalCredit: debtor.totalCredit,
        reminderNote: profile.notes || "",
        paymentHistory: history, // Array of past payments for modal breakdown
        lastPaymentDate: history[0]?.paymentDate || null, // Latest payment date
        lastPaymentAmount: history[0]?.amountPaid || 0, // Latest payment amount
        lastPaymentNote: history[0]?.note || "",
      };
    });

    // 7️⃣ SEND JSON RESPONSE TO FRONTEND
    // Structure keys (products, creditAccounts, operationalExpenses) match expected React state
    return res.status(200).json({
      success: true,
      products: productSales,
      creditAccounts,
      operationalExpenses,
    });
  } catch (error) {
    console.error("Error executing financial overview query:", error);
    return res.status(500).json({
      success: false,
      message: "Server error fetching analytics data.",
      error: error.message,
    });
  }
};

export const sendInvoiceReceiptEmail = async (req, res) => {
  try {
    const auth = getAuthContext(req);
    if (!auth) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized: Missing company context.",
      });
    }
    const { companyId, inputer } = auth;
    const { saleId } = req.params;

    // 1. Fetch sale information and populate the customer profile details
    const saleRecord = await Sale.findOne({ _id: saleId, companyId }).populate(
      "customer",
    );
    if (!saleRecord) {
      return res.status(404).json({
        success: false,
        message: "Sale transaction record not found.",
      });
    }

    const customerProfile = saleRecord.customer;
    if (!customerProfile || !customerProfile.email) {
      return res.status(400).json({
        success: false,
        message:
          "This transaction record is not associated with a valid customer email address account.",
      });
    }

    // 2. Fetch company details & business configuration (taxRate & receiptMessage)
    const [currentCompany, config] = await Promise.all([
      Company.findById(companyId),
      CompanyConfig.findOne({ company: companyId }),
    ]);

    const storeName = currentCompany?.name || "Our Store";
    const taxRate = Number(config?.taxRate) || 0;
    const receiptMessage =
      config?.receiptMessage ||
      "If you have any issues concerning this statement layout transaction, please reach out to customer care support.";

    // 3. Calculate Subtotal, Tax, Grand Total, and actual Owing balance
    const subtotal = Number(saleRecord.totalAmount) || 0;
    const taxAmount = (subtotal * taxRate) / 100;
    const grandTotal = subtotal + taxAmount;
    const amountPaid = Number(saleRecord.amountPaid) || 0;

    const rawBalance = grandTotal > amountPaid ? grandTotal - amountPaid : 0;
    const isOwing = saleRecord.paymentStatus !== "Paid" && rawBalance > 0;
    const amountOwe = isOwing ? rawBalance : 0;

    // 4. Format individual product line markup summaries
    const itemizedTextList = (saleRecord.items || [])
      .map(
        (item) =>
          `${item.qty}x ${item.name} @ GH₵${(item.unitPrice || 0).toFixed(2)}`,
      )
      .join(", ");

    // 5. Fire the email request payload out, passing tax breakdown & dynamic company info
    try {
      await sendUniversalMail("customer_receipt_Mail", {
        recipientEmail: customerProfile.email.toLowerCase().trim(),
        recipientName: customerProfile.fullName,
        companyName: storeName,
        invoiceNumber: saleRecord._id.toString(),
        itemsSummary: itemizedTextList,
        subtotal: `GH₵${subtotal.toFixed(2)}`,
        taxRate: taxRate,
        taxAmount: `GH₵${taxAmount.toFixed(2)}`,
        totalAmount: `GH₵${grandTotal.toFixed(2)}`,
        amountPaid: `GH₵${amountPaid.toFixed(2)}`,
        amountOwe: `GH₵${amountOwe.toFixed(2)}`,
        isOwing,
        paymentMethod: saleRecord.paymentMethod,
        receiptMessage: receiptMessage,
        subject: `Your Purchase Receipt from ${storeName} - Invoice #${saleRecord._id.toString().slice(-6).toUpperCase()}`,
      });

      // TRIGGER AUDIT LOG
      await logAudit(
        inputer,
        "EMAIL_RECEIPT",
        customerProfile._id,
        "Customer",
        "Customer",
        companyId,
        "Successful",
        `Invoice #${saleId}`,
      );
    } catch (mailError) {
      console.error(
        "Mail server error during receipt dispatch:",
        mailError.message,
      );
      return res.status(500).json({
        success: false,
        message:
          "The mail delivery subsystem failed to deliver the message statement.",
      });
    }

    return res.status(200).json({
      success: true,
      message: `Receipt copy successfully queued and dispatched to ${customerProfile.email}.`,
    });
  } catch (error) {
    console.error("Error processing email invoice dispatch:", error);
    return res.status(500).json({
      success: false,
      message: "Server error processing transaction confirmation email.",
    });
  }
};
