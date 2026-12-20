import type { Item, Issue, Purchase, StoreHealthScoreBreakdown } from '../types';

function parseNonNegativeNumber(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  return Number(parsed.toFixed(2));
}

/**
 * Single authoritative source for an item's available stock quantity.
 * Safely normalizes numeric and legacy string-numeric Firestore values without returning NaN or negative drift.
 */
export function getAuthoritativeAvailableStock(
  item: Pick<Item, 'currentStock'> | null | undefined
): number {
  if (!item) return 0;
  return parseNonNegativeNumber(item.currentStock) ?? 0;
}

/**
 * Single authoritative source for an item's Weighted Average Rate (AVG RATE / WAC).
 * Uses stored WAC (`averageStockRate`) directly whenever > 0 (or explicitly synced to 0 alongside `currentItemRate: 0`).
 * Falls back to `lastPurchaseRate` or `currentItemRate` only for legacy items where `averageStockRate` was not yet populated.
 */
export function getAuthoritativeAverageRate(
  item: Pick<Item, 'averageStockRate' | 'lastPurchaseRate' | 'currentItemRate'> | null | undefined
): number {
  if (!item) return 0;

  const wac = parseNonNegativeNumber(item.averageStockRate);
  const currentRate = parseNonNegativeNumber(item.currentItemRate);

  if (wac !== null && wac > 0) {
    return wac;
  }

  // If both WAC and Current Item Rate were explicitly set to 0, respect 0 instead of leaking lastPurchaseRate
  if (wac === 0 && currentRate === 0) {
    return 0;
  }

  const lastPurchase = parseNonNegativeNumber(item.lastPurchaseRate);
  if (lastPurchase !== null && lastPurchase > 0) {
    return lastPurchase;
  }

  if (currentRate !== null && currentRate > 0) {
    return currentRate;
  }

  return 0;
}

/**
 * Weighted Average Costing Formula:
 * New Average Cost = (Current Stock Qty * Current Average Cost + New Purchase Qty * New Purchase Rate) / (Current Stock Qty + New Purchase Qty)
 */
export function calculateWeightedAverageCost(
  currentStockQty: number,
  currentAvgCost: number,
  newPurchaseQty: number,
  newPurchaseRate: number
): number {
  const validCurrentQty = Math.max(0, Number(currentStockQty) || 0);
  const validCurrentCost = Math.max(0, Number(currentAvgCost) || 0);
  const validNewQty = Math.max(0, Number(newPurchaseQty) || 0);
  const validNewRate = Math.max(0, Number(newPurchaseRate) || 0);

  const totalQty = validCurrentQty + validNewQty;
  if (totalQty <= 0) {
    return Number((validNewRate > 0 ? validNewRate : validCurrentCost).toFixed(2));
  }
  if (validCurrentQty === 0) {
    return Number(validNewRate.toFixed(2));
  }

  const totalValue = (validCurrentQty * validCurrentCost) + (validNewQty * validNewRate);
  const result = totalValue / totalQty;
  return Number(result.toFixed(2));
}

/**
 * Single authoritative rate for Current Stock Valuation across Owner/Boss Dashboard,
 * Current Stock Inventory, and Stock Value reports.
 * Strictly uses the saved `currentItemRate` field from Firestore Item Master (including explicit 0).
 * Falls back to `averageStockRate` / `lastPurchaseRate` ONLY for legacy items where `currentItemRate`
 * was never saved on the Firestore document.
 */
export function getCurrentItemValuationRate(
  item: Pick<Item, 'currentItemRate' | 'averageStockRate' | 'lastPurchaseRate'> | null | undefined
): number {
  if (!item) return 0;

  const savedCurrentItemRate = parseNonNegativeNumber(item.currentItemRate);
  if (savedCurrentItemRate !== null) {
    return savedCurrentItemRate;
  }

  const wac = parseNonNegativeNumber(item.averageStockRate);
  if (wac !== null && wac > 0) {
    return wac;
  }

  const lastPurchase = parseNonNegativeNumber(item.lastPurchaseRate);
  if (lastPurchase !== null && lastPurchase > 0) {
    return lastPurchase;
  }

  return 0;
}

/**
 * Stock Value: Available Stock Quantity * Valuation Rate
 */
export function calculateStockValue(quantity: number, valuationRate: number): number {
  const validQty = parseNonNegativeNumber(quantity) ?? 0;
  const validRate = parseNonNegativeNumber(valuationRate) ?? 0;
  return Number((validQty * validRate).toFixed(2));
}

/**
 * Single authoritative inventory valuation calculation ensuring:
 * VALUE = Available Stock Quantity × Current Item Rate.
 * Preserves `averageRate` (stored WAC) alongside `valuationRate` (Current Item Rate)
 * so displays and reports stay 100% consistent without mutating WAC or historical data.
 */
export function calculateItemInventoryValuation(
  item: Pick<Item, 'currentStock' | 'averageStockRate' | 'lastPurchaseRate' | 'currentItemRate'> | null | undefined
): {
  availableStock: number;
  currentItemRate: number;
  averageRate: number;
  valuationRate: number;
  stockValue: number;
} {
  const availableStock = getAuthoritativeAvailableStock(item);
  const currentItemRate = getCurrentItemValuationRate(item);
  const averageRate = getAuthoritativeAverageRate(item);
  const valuationRate = currentItemRate;
  const stockValue = calculateStockValue(availableStock, valuationRate);
  return {
    availableStock,
    currentItemRate,
    averageRate,
    valuationRate,
    stockValue,
  };
}

/**
 * Calculates total active inventory valuation for the currently selected restaurant/tenant:
 * Total Inventory Value = Sum of (Available Stock Quantity × Current Item Rate).
 * Excludes archived (`inactive`) items and enforces tenant isolation when `restaurantId` is supplied.
 */
export function calculateTotalInventoryValue(
  items: Array<
    Pick<Item, 'currentStock' | 'currentItemRate' | 'averageStockRate' | 'lastPurchaseRate' | 'status' | 'restaurantId'>
  >,
  restaurantId?: string | null
): number {
  if (!Array.isArray(items) || items.length === 0) return 0;

  let total = 0;
  for (const item of items) {
    if (!item) continue;
    const normalizedStatus = String(item.status ?? 'active').trim().toLowerCase();
    if (normalizedStatus === 'inactive') continue;
    if (restaurantId && item.restaurantId && item.restaurantId !== restaurantId) continue;
    total += calculateItemInventoryValuation(item).stockValue;
  }

  return Number(total.toFixed(2));
}

export interface ItemValuationRevaluationPreview {
  availableStock: number;
  previousAverageRate: number;
  newAverageRate: number;
  previousStockValue: number;
  newStockValue: number;
  valueDelta: number;
  hasRateChange: boolean;
}

/**
 * Pure preview helper for explicit, confirmed inventory valuation (WAC) updates.
 * Guarantees Stock Value = Available Stock Quantity × Applicable Valuation Rate.
 */
export function calculateValuationRevaluationPreview(params: {
  availableStock: unknown;
  currentAverageRate: unknown;
  newAverageRate: unknown;
}): ItemValuationRevaluationPreview {
  const availableStock = parseNonNegativeNumber(params.availableStock) ?? 0;
  const previousAverageRate = parseNonNegativeNumber(params.currentAverageRate) ?? 0;
  const newAverageRate = parseNonNegativeNumber(params.newAverageRate) ?? 0;
  const previousStockValue = calculateStockValue(availableStock, previousAverageRate);
  const newStockValue = calculateStockValue(availableStock, newAverageRate);
  const valueDelta = Number((newStockValue - previousStockValue).toFixed(2));
  const hasRateChange = Math.abs(newAverageRate - previousAverageRate) >= 0.01;

  return {
    availableStock,
    previousAverageRate,
    newAverageRate,
    previousStockValue,
    newStockValue,
    valueDelta,
    hasRateChange,
  };
}

/**
 * Checks whether an item's Default Purchase Rate (`currentItemRate`) meaningfully differs
 * from its active Valuation Rate (`AVG RATE / WAC`).
 */
export function hasRateDivergence(currentItemRate: number, averageRate: number): boolean {
  const a = parseNonNegativeNumber(currentItemRate) ?? 0;
  const b = parseNonNegativeNumber(averageRate) ?? 0;
  return Math.abs(a - b) >= 0.01;
}

/**
 * Daily Consumption from historical issues
 */
export function calculateAverageDailyConsumption(
  issues: Issue[],
  itemId: string,
  daysRange = 14
): { avgDailyQty: number; hasData: boolean; totalConsumed: number } {
  const cutoffDate = new Date();
  cutoffDate.setDate(cutoffDate.getDate() - daysRange);
  const cutoffIso = cutoffDate.toISOString();

  const relevantIssues = issues.filter(
    (issue) => issue.itemId === itemId && issue.createdAt >= cutoffIso
  );

  const totalConsumed = relevantIssues.reduce((sum, issue) => sum + (Number(issue.quantity) || 0), 0);

  if (relevantIssues.length === 0 || totalConsumed <= 0) {
    return { avgDailyQty: 0, hasData: false, totalConsumed: 0 };
  }

  const avgDailyQty = totalConsumed / daysRange;
  return { avgDailyQty: Number(avgDailyQty.toFixed(2)), hasData: true, totalConsumed };
}

/**
 * Stock Days: Current Stock Quantity / Average Daily Consumption Quantity
 */
export function calculateStockDays(
  currentStock: number,
  avgDailyConsumption: number
): { days: number | null; label: string } {
  if (!avgDailyConsumption || avgDailyConsumption <= 0) {
    return { days: null, label: 'Insufficient consumption data' };
  }
  const days = currentStock / avgDailyConsumption;
  return { days: Number(days.toFixed(1)), label: `${days.toFixed(1)} days` };
}

/**
 * Excess Stock & Cash Blocked
 */
export function calculateExcessStock(
  item: Item,
  avgDailyConsumption: number
): {
  targetStockQty: number;
  excessQty: number;
  excessValue: number;
  isExcess: boolean;
} {
  const targetDays = item.targetStockDays || 5;
  const availableStock = getAuthoritativeAvailableStock(item);
  const rate = getCurrentItemValuationRate(item);

  if (!avgDailyConsumption || avgDailyConsumption <= 0) {
    // If no consumption history, treat stock exceeding maximumStock as potential excess
    if (item.maximumStock && availableStock > item.maximumStock) {
      const excessQty = availableStock - item.maximumStock;
      const excessValue = excessQty * rate;
      return {
        targetStockQty: item.maximumStock,
        excessQty: Number(excessQty.toFixed(2)),
        excessValue: Number(excessValue.toFixed(2)),
        isExcess: true,
      };
    }
    return { targetStockQty: 0, excessQty: 0, excessValue: 0, isExcess: false };
  }

  const targetStockQty = Number((avgDailyConsumption * targetDays).toFixed(2));
  const excessQty = Math.max(0, availableStock - targetStockQty);
  const excessValue = Number((excessQty * rate).toFixed(2));

  return {
    targetStockQty,
    excessQty: Number(excessQty.toFixed(2)),
    excessValue,
    isExcess: excessQty > 0,
  };
}

/**
 * 15-Day Purchase Requirement
 * Required Purchase = Math.max(0, (Expected 15-Day Consumption + Buffer) - Usable Current Stock)
 */
export function calculate15DayPurchaseRequirement(
  item: Item,
  avgDailyConsumption: number
): {
  recommendedQty: number;
  estimatedAmount: number;
  reason: string;
} {
  const availableStock = getAuthoritativeAvailableStock(item);
  const rate = getCurrentItemValuationRate(item);

  if (!avgDailyConsumption || avgDailyConsumption <= 0) {
    if (item.minimumStock && availableStock < item.minimumStock) {
      const target = item.maximumStock || item.minimumStock * 2;
      const qty = Math.max(0, target - availableStock);
      return {
        recommendedQty: Number(qty.toFixed(2)),
        estimatedAmount: Number((qty * rate).toFixed(2)),
        reason: `Current stock (${availableStock} ${item.unit}) is below minimum threshold (${item.minimumStock} ${item.unit}).`,
      };
    }
    return {
      recommendedQty: 0,
      estimatedAmount: 0,
      reason: 'Insufficient consumption data to forecast 15-day requirement.',
    };
  }

  const targetDays = item.targetStockDays || 5;
  const neededForCycle = avgDailyConsumption * Math.max(15, targetDays);
  const requiredPurchase = Math.max(0, neededForCycle - availableStock);

  if (requiredPurchase <= 0) {
    return {
      recommendedQty: 0,
      estimatedAmount: 0,
      reason: `Current stock is already sufficient for ${((availableStock / avgDailyConsumption) || 0).toFixed(1)} days.`,
    };
  }

  return {
    recommendedQty: Number(requiredPurchase.toFixed(2)),
    estimatedAmount: Number((requiredPurchase * rate).toFixed(2)),
    reason: `Projected 15-day need: ${neededForCycle.toFixed(1)} ${item.unit}, current stock: ${availableStock} ${item.unit}.`,
  };
}

/**
 * Store Health Score (0 - 100)
 * Evaluates real operational metrics transparently:
 * - Excess Stock penalty
 * - Low Stock / Stockout risk penalty
 * - High Vendor Due ratio
 * - High Wastage % penalty
 * - Physical Stock variance penalty
 * - Emergency Issues frequency penalty
 * - Price hike impact
 */
export function calculateStoreHealthScore(params: {
  totalStockValue: number;
  totalCashBlocked: number;
  itemsWithLowStockCount: number;
  totalItemsCount: number;
  totalVendorDue: number;
  totalPurchases30Days: number;
  totalWastageValue30Days: number;
  totalIssuesValue30Days: number;
  emergencyIssuesCount7Days: number;
  varianceIncidentsCount30Days: number;
  priceHikesCount30Days: number;
}): StoreHealthScoreBreakdown {
  const reasons: string[] = [];

  // 1. Stock Control Score (Max 25 pts)
  let stockControlScore = 25;
  if (params.totalItemsCount > 0) {
    const lowStockRatio = params.itemsWithLowStockCount / params.totalItemsCount;
    if (lowStockRatio > 0.3) {
      stockControlScore = 10;
      reasons.push(`${(lowStockRatio * 100).toFixed(0)}% of items are below reorder levels`);
    } else if (lowStockRatio > 0.1) {
      stockControlScore = 18;
      reasons.push(`${(lowStockRatio * 100).toFixed(0)}% of items are low on stock`);
    }
  }

  // 2. Excess Stock / Cash Blocked (Max 20 pts)
  let excessStockScore = 20;
  if (params.totalStockValue > 0) {
    const blockedRatio = params.totalCashBlocked / params.totalStockValue;
    if (blockedRatio > 0.4) {
      excessStockScore = 5;
      reasons.push(`High cash blocked: ${(blockedRatio * 100).toFixed(0)}% of store value is excess stock`);
    } else if (blockedRatio > 0.2) {
      excessStockScore = 12;
      reasons.push(`Moderate cash blocked: ${(blockedRatio * 100).toFixed(0)}% in excess inventory`);
    }
  }

  // 3. Vendor Due Ratio (Max 15 pts)
  let vendorDueScore = 15;
  if (params.totalPurchases30Days > 0) {
    const dueRatio = params.totalVendorDue / params.totalPurchases30Days;
    if (dueRatio > 0.8) {
      vendorDueScore = 5;
      reasons.push('High vendor dues relative to monthly purchase turnover');
    } else if (dueRatio > 0.5) {
      vendorDueScore = 10;
    }
  }

  // 4. Wastage Ratio (Max 15 pts)
  let wastageScore = 15;
  const turnover = params.totalIssuesValue30Days + params.totalWastageValue30Days;
  if (turnover > 0) {
    const wastageRatio = params.totalWastageValue30Days / turnover;
    if (wastageRatio > 0.08) {
      wastageScore = 3;
      reasons.push(`Critical wastage: ${(wastageRatio * 100).toFixed(1)}% of consumed stock is spoiled or expired`);
    } else if (wastageRatio > 0.03) {
      wastageScore = 9;
      reasons.push(`Elevated wastage at ${(wastageRatio * 100).toFixed(1)}%`);
    }
  }

  // 5. Variance Score (Max 10 pts)
  let varianceScore = 10;
  if (params.varianceIncidentsCount30Days >= 5) {
    varianceScore = 2;
    reasons.push(`${params.varianceIncidentsCount30Days} physical audit variances recorded this month`);
  } else if (params.varianceIncidentsCount30Days >= 2) {
    varianceScore = 6;
  }

  // 6. Emergency Issues Score (Max 10 pts)
  let emergencyScore = 10;
  if (params.emergencyIssuesCount7Days >= 5) {
    emergencyScore = 2;
    reasons.push(`${params.emergencyIssuesCount7Days} emergency requisitions in the last 7 days`);
  } else if (params.emergencyIssuesCount7Days >= 2) {
    emergencyScore = 6;
  }

  // 7. Price Hike Guard (Max 5 pts)
  let priceHikeScore = 5;
  if (params.priceHikesCount30Days >= 3) {
    priceHikeScore = 2;
    reasons.push(`${params.priceHikesCount30Days} raw material price hikes detected recently`);
  }

  const finalScore = Math.max(
    0,
    Math.min(
      100,
      stockControlScore +
        excessStockScore +
        vendorDueScore +
        wastageScore +
        varianceScore +
        emergencyScore +
        priceHikeScore
    )
  );

  if (reasons.length === 0) {
    reasons.push('Healthy inventory turnover and controlled stock days');
  }

  return {
    score: finalScore,
    stockControlScore,
    excessStockScore,
    vendorDueScore,
    wastageScore,
    varianceScore,
    emergencyScore,
    priceHikeScore,
    reasons,
  };
}

/**
 * Where Did My Money Go:
 * Stock Consumed = Opening Stock + Purchases - Closing Stock
 */
export function calculateWhereDidMyMoneyGo(
  openingStockValue: number,
  purchasesValue: number,
  closingStockValue: number,
  departmentIssues: { departmentName: string; value: number }[],
  wastageValue: number
) {
  const stockConsumed = Math.max(0, openingStockValue + purchasesValue - closingStockValue);
  const totalRecordedOutflow = departmentIssues.reduce((sum, d) => sum + d.value, 0) + wastageValue;

  return {
    openingStockValue: Number(openingStockValue.toFixed(2)),
    purchasesValue: Number(purchasesValue.toFixed(2)),
    closingStockValue: Number(closingStockValue.toFixed(2)),
    stockConsumed: Number(stockConsumed.toFixed(2)),
    totalRecordedOutflow: Number(totalRecordedOutflow.toFixed(2)),
    departmentBreakdown: departmentIssues.map((dept) => ({
      name: dept.departmentName,
      value: Number(dept.value.toFixed(2)),
      percent: stockConsumed > 0 ? Number(((dept.value / stockConsumed) * 100).toFixed(1)) : 0,
    })),
    wastageValue: Number(wastageValue.toFixed(2)),
    wastagePercent: stockConsumed > 0 ? Number(((wastageValue / stockConsumed) * 100).toFixed(1)) : 0,
  };
}

/**
 * Derives accurate invoice payment metrics from purchase records
 */
export function getPurchasePaymentInfo(purchase: Purchase): {
  status: 'PAID' | 'PARTIALLY_PAID' | 'UNPAID';
  displayStatus: 'PAID' | 'PARTIALLY PAID' | 'UNPAID';
  paidAmount: number;
  remainingAmount: number;
  badgeVariant: 'success' | 'warning' | 'danger';
} {
  const netAmount = Math.max(0, Number(purchase.netAmount) || 0);
  let paidAmount = 0;

  if (purchase.paidAmount !== undefined && purchase.paidAmount !== null) {
    paidAmount = Math.max(0, Number(purchase.paidAmount) || 0);
  } else {
    const rawStatus = String(purchase.paymentStatus || '').toUpperCase();
    if (rawStatus === 'PAID') {
      paidAmount = netAmount;
    } else {
      paidAmount = 0;
    }
  }

  // Ensure paid does not exceed net for display calculations
  paidAmount = Math.min(paidAmount, netAmount);

  const remainingAmount =
    purchase.remainingAmount !== undefined && purchase.remainingAmount !== null
      ? Math.max(0, Number(purchase.remainingAmount) || 0)
      : Math.max(0, Number((netAmount - paidAmount).toFixed(2)));

  if (remainingAmount <= 0.01 && (paidAmount > 0 || netAmount === 0)) {
    return {
      status: 'PAID',
      displayStatus: 'PAID',
      paidAmount: netAmount,
      remainingAmount: 0,
      badgeVariant: 'success',
    };
  } else if (paidAmount > 0.01) {
    return {
      status: 'PARTIALLY_PAID',
      displayStatus: 'PARTIALLY PAID',
      paidAmount: Number(paidAmount.toFixed(2)),
      remainingAmount: Number(remainingAmount.toFixed(2)),
      badgeVariant: 'warning',
    };
  } else {
    return {
      status: 'UNPAID',
      displayStatus: 'UNPAID',
      paidAmount: 0,
      remainingAmount: netAmount,
      badgeVariant: 'danger',
    };
  }
}

export type InventoryStockStatusCode = 'INACTIVE' | 'OUT_OF_STOCK' | 'LOW_STOCK' | 'IN_STOCK';

export interface InventoryStockStatusInfo {
  code: InventoryStockStatusCode;
  pdfLabel: 'INACTIVE' | 'OUT OF STOCK' | 'LOW STOCK' | 'IN STOCK';
  uiLabel: 'Inactive' | 'Out of Stock' | 'Low Stock' | 'In Stock';
  filterBucket: 'LOW' | 'EXCESS' | 'SUFFICIENT';
  minThreshold: number;
  isOutOfStock: boolean;
  isLowStock: boolean;
  isInStock: boolean;
  isInactive: boolean;
  isExcess: boolean;
}

/**
 * Single source of truth for Inventory Stock Status shared across the live Current Stock UI
 * and Current Stock Inventory PDF report.
 * Respects existing minimumStock, reorderLevel, inactive status, and excess stock rules.
 */
export function getInventoryStockStatus(
  item: Pick<Item, 'currentStock' | 'minimumStock' | 'reorderLevel' | 'status'>,
  isExcess: boolean = false
): InventoryStockStatusInfo {
  const currentStock = getAuthoritativeAvailableStock(item);
  const minThreshold =
    Number(item.minimumStock) > 0
      ? Number(item.minimumStock)
      : Number(item.reorderLevel) > 0
      ? Number(item.reorderLevel)
      : 0;

  if (item.status === 'inactive') {
    return {
      code: 'INACTIVE',
      pdfLabel: 'INACTIVE',
      uiLabel: 'Inactive',
      filterBucket: 'SUFFICIENT',
      minThreshold,
      isOutOfStock: false,
      isLowStock: false,
      isInStock: false,
      isInactive: true,
      isExcess: false,
    };
  }

  if (currentStock <= 0) {
    return {
      code: 'OUT_OF_STOCK',
      pdfLabel: 'OUT OF STOCK',
      uiLabel: 'Out of Stock',
      filterBucket: 'LOW',
      minThreshold,
      isOutOfStock: true,
      isLowStock: false,
      isInStock: false,
      isInactive: false,
      isExcess: false,
    };
  }

  if (minThreshold > 0 && currentStock <= minThreshold) {
    return {
      code: 'LOW_STOCK',
      pdfLabel: 'LOW STOCK',
      uiLabel: 'Low Stock',
      filterBucket: 'LOW',
      minThreshold,
      isOutOfStock: false,
      isLowStock: true,
      isInStock: false,
      isInactive: false,
      isExcess: false,
    };
  }

  return {
    code: 'IN_STOCK',
    pdfLabel: 'IN STOCK',
    uiLabel: 'In Stock',
    filterBucket: isExcess ? 'EXCESS' : 'SUFFICIENT',
    minThreshold,
    isOutOfStock: false,
    isLowStock: false,
    isInStock: true,
    isInactive: false,
    isExcess,
  };
}


