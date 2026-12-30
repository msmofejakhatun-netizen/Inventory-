import type { PermissionKey, CustomPermissionsMap } from '../utils/rbac';

export type { PermissionKey, CustomPermissionsMap };

export type UserRole = 'OWNER' | 'MANAGER' | 'STOREKEEPER' | 'DEPARTMENT_STAFF';

export interface UserProfile {
  uid: string;
  name: string;
  nameUpdatedAt?: string;
  email?: string;
  phone?: string;
  photoURL?: string;
  createdAt: string;
  lastLoginAt: string;
  accountStatus: 'active' | 'suspended';
  role?: UserRole;
  restaurantIds: string[];
}

export interface AccountDirectoryEntry {
  lookupId: string;
  uid: string;
  displayName: string;
  hasAccount: boolean;
  belongsToAnyRestaurant: boolean;
  restaurantCount: number;
  updatedAt: string;
}

export interface Restaurant {
  id: string;
  name: string;
  address?: string;
  phone?: string;
  country: string;
  currency: string;
  currencySymbol: string;
  timezone: string;
  taxSystem: string;
  numberOfOutlets: number;
  ownerUid: string;
  priceHikeThresholdPercent?: number; // e.g. 2.0%
  defaultTargetDays?: number; // e.g. 5 days
  accountStatus?: 'ACTIVE' | 'DELETED';
  isDeleted?: boolean;
  deletedAt?: string | null;
  deletedByUid?: string | null;
  deletedByEmail?: string | null;
  deletionReason?: string | null;
  retentionUntil?: string | null;
  operationalDataPurgedAt?: string | null;
  operationalDataPurgedByUid?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface RestaurantUser {
  uid: string;
  name: string;
  nameUpdatedAt?: string;
  email?: string;
  phone?: string;
  phoneVerifiedAt?: string;
  phoneVerificationMethod?: 'FIREBASE_PHONE_OTP';
  role: UserRole;
  permissions?: CustomPermissionsMap;
  departmentId?: string | null;
  departmentName?: string | null;
  restaurantId: string;
  status: 'active' | 'inactive' | 'ACTIVE' | 'INVITED' | 'INACTIVE' | 'SUSPENDED';
  accountStatus?: 'ACTIVE' | 'SUSPENDED';
  authorizedByUid?: string;
  authorizedByName?: string;
  authorizedAt?: string;
  authorizationId?: string;
  lastLoginAt?: string;
  createdAt: string;
}

export interface StaffAuthorization {
  id: string;
  restaurantId: string;
  restaurantName?: string;
  email: string;
  phone?: string;
  phoneVerifiedAt?: string;
  phoneVerificationMethod?: 'FIREBASE_PHONE_OTP';
  targetUid?: string | null;
  fullName: string;
  nameUpdatedAt?: string;
  role: UserRole;
  permissions?: CustomPermissionsMap;
  departmentId?: string | null;
  departmentName?: string | null;
  status: 'ACTIVE' | 'INVITED' | 'INACTIVE' | 'SUSPENDED';
  accountStatus: 'ACTIVE' | 'SUSPENDED';
  authorizedByUid: string;
  authorizedByName?: string;
  authorizedByRole?: UserRole;
  authorizedAt: string;
  invitedAt?: string;
  lastLoginAt?: string;
  attachedUid?: string | null;
}

export interface PhoneOtpVerificationProof {
  uid: string;
  phone: string;
  verifiedAt: string;
  method: 'FIREBASE_PHONE_OTP';
  lastVerifiedRestaurantId?: string;
}

export interface StaffInvitation {
  id: string;
  restaurantId: string;
  restaurantName?: string;
  email: string;
  phone?: string;
  fullName: string;
  requestedRole: UserRole;
  permissions?: CustomPermissionsMap;
  departmentId?: string | null;
  departmentName?: string | null;
  invitedByUid: string;
  invitedByName?: string;
  invitedByRole?: UserRole;
  invitedAt: string;
  status: 'PENDING' | 'ACCEPTED' | 'REVOKED' | 'EXPIRED';
  acceptedAt?: string;
  acceptedByUid?: string;
}

export interface Department {
  id: string;
  name: string;
  description?: string;
  restaurantId: string;
  createdAt: string;
}

export type BarcodeFormat = 'EAN13' | 'EAN8' | 'UPCA' | 'CODE128' | 'QR';

export interface SecondaryBarcodeMapping {
  code: string;
  format: BarcodeFormat;
  packageUnitLabel: string;
  conversionFactor: number;
}

export interface Item {
  id: string;
  name: string;
  category: string;
  unit: string;
  departmentId?: string;
  departmentName?: string;
  primaryVendorId?: string;
  primaryVendorName?: string;
  currentStock: number;
  minimumStock: number;
  maximumStock: number;
  targetStockDays: number;
  currentItemRate?: number;
  lastPurchaseRate: number;
  averageStockRate: number;
  taxPercent: number;
  shelfLifeDays?: number;
  reorderLevel: number;
  status: 'active' | 'inactive';
  // Barcode & Packaging Unit Conversion Fields
  barcode?: string;
  barcodeFormat?: BarcodeFormat;
  internalItemCode?: string;
  packageUnitLabel?: string;
  packageConversionFactor?: number;
  secondaryBarcodes?: SecondaryBarcodeMapping[];
  barcodeAssignedAt?: string;
  barcodeAssignedByUid?: string;
  barcodeAssignedByName?: string;
  restaurantId: string;
  updatedAt: string;
}

export interface BarcodeRegistryEntry {
  key: string;
  barcode: string;
  format: BarcodeFormat;
  itemId: string;
  itemName: string;
  packageUnitLabel?: string;
  conversionFactor?: number;
  isPrimary?: boolean;
  restaurantId: string;
  assignedByUid: string;
  assignedByName: string;
  createdAt: string;
  updatedAt: string;
}

export type ScanTransactionType =
  | 'STOCK_IN'
  | 'DEPT_ISSUE'
  | 'BARCODE_ASSIGNED'
  | 'BARCODE_UPDATED';

export type ScanTransactionStatus = 'SUCCESS' | 'FAILED' | 'CANCELLED';

export interface ScanHistoryRecord {
  id: string;
  restaurantId: string;
  itemId: string;
  itemName: string;
  barcode: string;
  barcodeFormat: BarcodeFormat;
  scannedQuantity: number;
  packageUnitLabel: string;
  conversionFactor: number;
  convertedStockQuantity: number;
  stockUnit: string;
  transactionType: ScanTransactionType;
  transactionStatus: ScanTransactionStatus;
  departmentId?: string;
  departmentName?: string;
  referenceId?: string;
  referenceNumber?: string;
  scannedByUid: string;
  scannedByName: string;
  scannedByRole?: UserRole;
  notes?: string;
  createdAt: string;
}

export interface Vendor {
  id: string;
  name: string;
  contactPerson?: string;
  phone?: string;
  mobile?: string;
  email?: string;
  address?: string;
  gstNumber?: string;
  taxNumber?: string;
  paymentTerms?: string;
  creditDays: number;
  openingDue: number;
  totalPurchases: number;
  totalPaid: number;
  currentDue: number;
  restaurantId: string;
  createdAt: string;
}

export type PurchaseStockTreatment = 'ADD_TO_INVENTORY' | 'BILL_RECORD_ONLY';

export type PurchaseBillSource = 'PURCHASE_ORDER' | 'PURCHASE_INWARD';

export type GstSupplyType = 'INTRA_STATE' | 'INTER_STATE';
export type DiscountType = 'PERCENT' | 'FIXED';
export type RoundOffMode = 'AUTO' | 'MANUAL' | 'NONE';
export type ReceiveInvoicePricingMode = 'USE_PO_VALUES' | 'ACTUAL_SUPPLIER_INVOICE';

export interface PurchaseItemRow {
  itemId: string;
  itemName: string;
  category: string;
  unit: string;
  quantity: number;
  rate: number;
  purchaseRate?: number;
  taxPercent?: number;
  taxAmount?: number;
  total: number;
  amount?: number;
  // Unified Item-Wise GST & Discount Fields
  hsnSac?: string;
  grossAmount?: number;
  discountEnabled?: boolean;
  discountType?: DiscountType;
  discountValue?: number;
  discountAmount?: number;
  taxableAmount?: number;
  gstEnabled?: boolean;
  gstPercent?: number;
  supplyType?: GstSupplyType;
  cgstPercent?: number;
  sgstPercent?: number;
  igstPercent?: number;
  cgstAmount?: number;
  sgstAmount?: number;
  igstAmount?: number;
  gstAmount?: number;
  finalAmount?: number;
  effectiveUnitCost?: number;
  // PO comparison snapshot when received from a PO
  poOrderedQty?: number;
  poEstimatedRate?: number;
  poEstimatedAmount?: number;
  poDiscountAmount?: number;
  poGstPercent?: number;
  poGstAmount?: number;
  stockTreatment?: PurchaseStockTreatment;
  isCustomItem?: boolean;
  addedDuringBillVerification?: boolean;
  addedReason?: string;
  addedByUid?: string;
  addedByName?: string;
  addedAt?: string;
  createdInventoryMasterOnConfirm?: boolean;
  previousRate: number;
  priceHikeAbsolute: number;
  priceHikePercent: number;
  isPriceHike: boolean;
  currentStock: number;
  targetStockDays: number;
  isAboveTarget: boolean;
  // Optional barcode & pack scan metadata
  scannedBarcode?: string;
  barcodeFormat?: BarcodeFormat;
  scannedPackCount?: number;
  packageUnitLabel?: string;
  packageConversionFactor?: number;
  // Optional proportional share of bill-level overall discount deducted before GST
  overallDiscountShare?: number;
}

export type PurchasePaymentStatus = 'UNPAID' | 'PARTIALLY_PAID' | 'PAID' | 'unpaid' | 'partially_paid' | 'paid';

export type PurchaseBillStatus = 'LOCKED' | 'PARTIALLY_RECEIVED' | 'OPEN';

export type BillVerificationAuditAction =
  | 'ITEM_ADDED'
  | 'ITEM_REMOVED'
  | 'ITEM_RESTORED'
  | 'QTY_UPDATED';

export interface BillVerificationAuditEntry {
  id: string;
  action: BillVerificationAuditAction;
  itemId: string;
  itemName: string;
  unit: string;
  originalQty: number;
  updatedQty: number;
  reason: string;
  isPoItem: boolean;
  isAddedItem?: boolean;
  isCustomItem?: boolean;
  createInventoryMaster?: boolean;
  actorUid: string;
  actorName: string;
  timestamp: string;
}

export interface RemovedVerificationItemSnapshot {
  itemId: string;
  itemName: string;
  unit: string;
  orderedQty: number;
  estimatedRate: number;
  estimatedAmount: number;
  removalReason: string;
  removedByUid: string;
  removedByName: string;
  removedAt: string;
  wasAddedDuringVerification?: boolean;
}

export interface Purchase {
  id: string;
  billNumber: string;
  billDate: string;
  vendorId: string;
  vendorName: string;
  totalAmount: number;
  subtotalAmount?: number;
  // Unified GST, Discount & Round-Off Summary (historical snapshot)
  supplyType?: GstSupplyType;
  totalQuantity?: number;
  grossSubtotal?: number;
  totalDiscount?: number;
  taxableValue?: number;
  cgstTotal?: number;
  sgstTotal?: number;
  igstTotal?: number;
  totalGst?: number;
  taxAmount?: number;
  roundOffMode?: RoundOffMode;
  roundOff?: number;
  netAmount: number;
  // PO vs Actual Supplier Invoice Reconciliation
  invoicePricingMode?: ReceiveInvoicePricingMode;
  poEstimatedTotal?: number;
  vendorEnteredInvoiceTotal?: number;
  poVsActualDifference?: number;
  paidAmount?: number;
  remainingAmount?: number;
  paymentStatus: PurchasePaymentStatus;
  source?: PurchaseBillSource;
  stockPurchaseSubtotal?: number;
  nonStockPurchaseSubtotal?: number;
  customItemsCount?: number;
  addedVerificationItemsCount?: number;
  removedVerificationItemsCount?: number;
  removedVerificationItems?: RemovedVerificationItemSnapshot[];
  billVerificationAuditHistory?: BillVerificationAuditEntry[];
  isOverride: boolean;
  overrideReason?: string;
  itemsCount: number;
  items: PurchaseItemRow[];
  poId?: string;
  poNumber?: string;
  receiveSubmissionId?: string;
  receivedAt?: string;
  receivingBatchNumber?: number;
  isLocked?: boolean;
  billStatus?: PurchaseBillStatus;
  lockedAt?: string;
  lockedByUid?: string;
  lockedByName?: string;
  lockedReason?: string;
  originalTotalAmount?: number;
  correctedTotalAmount?: number;
  correctionAdjustmentTotal?: number;
  correctionCount?: number;
  lastCorrectionAt?: string;
  lastCorrectionId?: string;
  invoiceImageUrl?: string;
  billPhotoUrl?: string;
  invoiceImagePath?: string;
  invoiceFileName?: string;
  invoiceMimeType?: string;
  overallDiscountAmount?: number;
  paymentMode?: string;
  paymentReference?: string;
  notes?: string;
  originalSnapshot?: PurchaseOriginalSnapshot;
  aiScanUsed?: boolean;
  aiScanConfidence?: 'HIGH' | 'MEDIUM' | 'LOW';
  recordedByUid: string;
  recordedByName: string;
  restaurantId: string;
  createdAt: string;
  updatedAt?: string;
}

export interface PurchaseOriginalSnapshot {
  billNumber: string;
  billDate: string;
  vendorId: string;
  vendorName: string;
  supplyType?: GstSupplyType;
  overallDiscountAmount?: number;
  grossSubtotal?: number;
  totalDiscount?: number;
  taxableValue?: number;
  cgstTotal?: number;
  sgstTotal?: number;
  igstTotal?: number;
  totalGst?: number;
  roundOffMode?: RoundOffMode;
  roundOff?: number;
  totalAmount: number;
  netAmount: number;
  paymentStatus?: PurchasePaymentStatus;
  paidAmount?: number;
  paymentMode?: string;
  paymentReference?: string;
  notes?: string;
  items: PurchaseItemRow[];
  capturedAt: string;
}

export interface BillCorrectionHeaderChange {
  field: string;
  label: string;
  oldValue: string;
  newValue: string;
}

export interface BillCorrectionItemDelta {
  itemId: string;
  itemName: string;
  previousItemName?: string;
  correctedItemName?: string;
  unit: string;
  previousUnit?: string;
  correctedUnit?: string;
  stockTreatment: PurchaseStockTreatment;
  isCustomItem?: boolean;
  previousQuantity: number;
  correctedQuantity: number;
  quantityDelta: number;
  previousRate: number;
  correctedRate: number;
  rateDelta: number;
  previousAmount: number;
  correctedAmount: number;
  amountDelta: number;
  previousDiscountEnabled?: boolean;
  correctedDiscountEnabled?: boolean;
  previousDiscountType?: DiscountType;
  correctedDiscountType?: DiscountType;
  previousDiscountValue?: number;
  correctedDiscountValue?: number;
  previousDiscountAmount?: number;
  correctedDiscountAmount?: number;
  previousGstEnabled?: boolean;
  correctedGstEnabled?: boolean;
  previousGstPercent?: number;
  correctedGstPercent?: number;
  previousGstAmount?: number;
  correctedGstAmount?: number;
  previousTaxableAmount?: number;
  correctedTaxableAmount?: number;
  hsnSac?: string;
  previousHsnSac?: string;
  correctedHsnSac?: string;
  stockAdjusted: boolean;
  previousItemStock?: number;
  newItemStock?: number;
  stockTransactionId?: string;
}

export interface BillCorrectionRecord {
  id: string;
  restaurantId: string;
  originalBillId: string;
  billNumber: string;
  previousBillNumber?: string;
  correctedBillNumber?: string;
  previousBillDate?: string;
  correctedBillDate?: string;
  originalPoId?: string;
  originalPoNumber?: string;
  vendorId: string;
  vendorName: string;
  previousVendorId?: string;
  correctedVendorId?: string;
  previousVendorName?: string;
  correctedVendorName?: string;
  previousOverallDiscount?: number;
  correctedOverallDiscount?: number;
  previousPaymentStatus?: string;
  correctedPaymentStatus?: string;
  previousPaidAmount?: number;
  correctedPaidAmount?: number;
  previousPaymentMode?: string;
  correctedPaymentMode?: string;
  previousPaymentReference?: string;
  correctedPaymentReference?: string;
  previousNotes?: string;
  correctedNotes?: string;
  headerChanges?: BillCorrectionHeaderChange[];
  originalItems: PurchaseItemRow[];
  correctedItems: PurchaseItemRow[];
  itemDeltas: BillCorrectionItemDelta[];
  previousAmount: number;
  correctedAmount: number;
  differenceAmount: number;
  supplyType?: GstSupplyType;
  previousTaxableValue?: number;
  correctedTaxableValue?: number;
  previousTotalDiscount?: number;
  correctedTotalDiscount?: number;
  previousTotalGst?: number;
  correctedTotalGst?: number;
  previousRoundOff?: number;
  correctedRoundOff?: number;
  stockAdjusted: boolean;
  stockAdjustmentTransactionIds: string[];
  vendorBalanceAdjusted: boolean;
  correctionReason: string;
  actorUid: string;
  actorName: string;
  actorEmail?: string;
  actorRole: 'OWNER' | 'MANAGER' | 'SUPER_ADMIN';
  idempotencyKey: string;
  createdAt: string;
}

export type StockTransactionType =
  | 'PURCHASE_RECEIVE'
  | 'DEPT_ISSUE'
  | 'EMERGENCY_ISSUE'
  | 'WASTAGE'
  | 'PHYSICAL_ADJUSTMENT'
  | 'BILL_CORRECTION_ADJUSTMENT'
  | 'ISSUE_CORRECTION';

export interface StockTransaction {
  id: string;
  itemId: string;
  itemName: string;
  unit?: string;
  type: StockTransactionType;
  quantity: number; // positive for addition, negative or absolute for issue/wastage
  previousStock?: number;
  newStock?: number;
  rate: number;
  value: number;
  departmentId?: string;
  departmentName?: string;
  staffUid?: string;
  staffName?: string;
  actorUid?: string;
  actorName?: string;
  reason?: string;
  referenceId?: string;
  restaurantId: string;
  createdAt: string;
}

export interface Issue {
  id: string;
  sessionId?: string;
  issueNumber?: string;
  issueDate?: string; // Actual selected business issue date (YYYY-MM-DD in restaurant timezone)
  originalIssueDate?: string; // Immutable original issue date preserved on first date edit
  isBackdated?: boolean;
  departmentId: string;
  departmentName: string;
  itemId: string;
  itemName: string;
  unit: string;
  quantity: number;
  rate: number;
  value: number;
  originalRate?: number;
  originalValue?: number;
  staffUid: string;
  staffName: string;
  issuedByUid: string;
  issuedByName: string;
  shift: 'MORNING' | 'EVENING' | 'NIGHT' | 'GENERAL';
  notes?: string;
  editCount?: number;
  lastEditedAt?: string;
  lastEditedByUid?: string;
  lastEditedByName?: string;
  lastEditReason?: string;
  restaurantId: string;
  createdAt: string; // Actual system entry creation timestamp (ISO)
  updatedAt?: string;
}

export interface IssueSignature {
  status: 'PENDING' | 'SIGNED';
  signerUid?: string;
  signerName?: string;
  signerRole?: UserRole;
  signedAt?: string;
  signatureDataUrl?: string;
}

export interface IssueSessionItem {
  itemId: string;
  itemName: string;
  quantity: number;
  unit: string;
  rate: number;
  value: number;
  originalRate?: number;
  originalValue?: number;
  issueRecordId?: string;
  scannedBarcode?: string;
  barcodeFormat?: BarcodeFormat;
  scannedCount?: number;
  packageUnitLabel?: string;
  conversionFactor?: number;
}

export interface IssueSessionOriginalSnapshot {
  issueDate: string;
  departmentId: string;
  departmentName: string;
  notes?: string;
  items: IssueSessionItem[];
  totalValue: number;
  capturedAt: string;
}

export interface IssueSession {
  id: string;
  issueNumber: string;
  issueDate: string; // Actual selected business issue date (YYYY-MM-DD in restaurant local timezone)
  issueTime: string; // HH:mm in restaurant local timezone
  timezone: string;
  isBackdated?: boolean; // True when issueDate < local calendar date of createdAt
  restaurantId: string;
  departmentId: string;
  departmentName: string;
  shift: Issue['shift'];
  issuedByUid: string;
  issuedByName: string;
  issuedByRole?: UserRole;
  receivedByUid?: string | null;
  receivedByName: string;
  notes?: string;
  items: IssueSessionItem[];
  totalItems: number;
  totalValue: number;
  managerSignature: IssueSignature;
  receiverSignature: IssueSignature;
  originalSnapshot?: IssueSessionOriginalSnapshot;
  editCount?: number;
  lastEditedAt?: string;
  lastEditedByUid?: string;
  lastEditedByName?: string;
  lastEditReason?: string;
  isLegacy?: boolean;
  issueSource?: 'MANUAL' | 'BARCODE_SCANNER';
  createdAt: string; // Actual system entry creation timestamp (ISO)
  updatedAt?: string;
}

export interface IssueCorrectionStockAdjustment {
  itemId: string;
  itemName: string;
  unit: string;
  stockDelta: number; // positive = returned to store stock, negative = additional deduction from store stock
  previousStock: number;
  newStock: number;
  rate: number;
  value: number;
  stockTransactionId?: string;
}

export interface IssueCorrectionItemDelta {
  lineIndex: number;
  originalItemId: string;
  originalItemName: string;
  originalUnit: string;
  originalQuantity: number;
  originalRate: number;
  originalValue: number;
  updatedItemId: string;
  updatedItemName: string;
  updatedUnit: string;
  updatedQuantity: number;
  updatedRate: number;
  updatedValue: number;
  itemChanged: boolean;
  quantityDelta: number; // updatedQuantity - originalQuantity when same item
  issueRecordId?: string;
}

export interface IssueCorrectionRecord {
  id: string;
  restaurantId: string;
  issueSessionId: string;
  issueNumber: string;
  isLegacyIssue: boolean;
  legacyIssueId?: string;
  correctionType?: 'QUANTITY_OR_DETAILS' | 'PRICE_ONLY';
  originalDepartmentId: string;
  originalDepartmentName: string;
  updatedDepartmentId: string;
  updatedDepartmentName: string;
  originalIssueDate: string;
  updatedIssueDate: string;
  originalNotes?: string;
  updatedNotes?: string;
  originalItems: IssueSessionItem[];
  updatedItems: IssueSessionItem[];
  originalTotalValue: number;
  updatedTotalValue: number;
  itemDeltas: IssueCorrectionItemDelta[];
  stockAdjustments: IssueCorrectionStockAdjustment[];
  stockAdjusted: boolean;
  stockTransactionIds: string[];
  hadHistoricalOrSignedWarning: boolean;
  warningReasons: string[];
  correctionReason: string;
  editedByUid: string;
  editedByName: string;
  editedByRole: UserRole;
  idempotencyKey: string;
  createdAt: string;
}

export type EmergencyReason =
  | 'Stock finished'
  | 'Unexpected rush'
  | 'Wrong estimation'
  | 'Wastage'
  | 'Preparation increased'
  | 'Other';

export interface EmergencyIssue {
  id: string;
  departmentId: string;
  departmentName: string;
  itemId: string;
  itemName: string;
  unit: string;
  quantity: number;
  rate: number;
  value: number;
  reason: EmergencyReason;
  customReason?: string;
  staffUid: string;
  staffName: string;
  restaurantId: string;
  createdAt: string;
}

export type WastageReason =
  | 'Expired'
  | 'Spoiled'
  | 'Burnt'
  | 'Damaged'
  | 'Overproduction'
  | 'Spillage'
  | 'Other';

export interface Wastage {
  id: string;
  itemId: string;
  itemName: string;
  unit: string;
  quantity: number;
  rate: number;
  value: number;
  departmentId?: string;
  departmentName?: string;
  reason: WastageReason;
  staffUid: string;
  staffName: string;
  notes?: string;
  restaurantId: string;
  createdAt: string;
}

export interface StockCount {
  id: string;
  itemId: string;
  itemName: string;
  unit: string;
  systemStock: number;
  physicalStock: number;
  varianceQuantity: number;
  varianceValue: number;
  rate: number;
  reason: string;
  countedByUid: string;
  countedByName: string;
  actorRole?: UserRole;
  adjustmentType?: 'INCREASE' | 'DECREASE' | 'NO_CHANGE';
  restaurantId: string;
  createdAt: string;
}

export type PaymentMode = 'Cash' | 'UPI' | 'Bank Transfer' | 'Card' | 'Other';

export interface VendorPayment {
  id: string;
  vendorId: string;
  vendorName: string;
  purchaseId?: string;
  billNumber?: string;
  amount: number;
  paymentMode: PaymentMode;
  paymentDate?: string;
  reference?: string;
  notes?: string;
  recordedByUid: string;
  recordedByName: string;
  restaurantId: string;
  createdAt: string;
  updatedAt?: string;
}

export type PurchaseOrderStatus =
  | 'DRAFT'
  | 'PENDING_SEND'
  | 'SENT'
  | 'RECEIVED'
  | 'PARTIALLY_RECEIVED'
  | 'CANCELLED'
  | 'FULFILLED';

export interface PurchaseOrderItem {
  itemId: string;
  itemName: string;
  unit: string;
  orderedQty: number;
  recommendedQuantity?: number; // legacy support
  estimatedRate: number;
  estimatedAmount: number; // Final estimated line amount (after PO discount + PO GST)
  // PO-level Estimated Item-Wise GST & Discount Fields (NEVER silently overwritten on Receive)
  hsnSac?: string;
  grossAmount?: number;
  discountEnabled?: boolean;
  discountType?: DiscountType;
  discountValue?: number;
  discountAmount?: number;
  taxableAmount?: number;
  gstEnabled?: boolean;
  gstPercent?: number;
  supplyType?: GstSupplyType;
  cgstPercent?: number;
  sgstPercent?: number;
  igstPercent?: number;
  cgstAmount?: number;
  sgstAmount?: number;
  igstAmount?: number;
  gstAmount?: number;
  finalAmount?: number;
  reason?: string;
  receivedQty?: number;
  missingQty?: number;
  actualRate?: number;
  actualAmount?: number;
  // Separate Actual Supplier Invoice fields captured during Receive Order
  actualDiscountEnabled?: boolean;
  actualDiscountType?: DiscountType;
  actualDiscountValue?: number;
  actualDiscountAmount?: number;
  actualTaxableAmount?: number;
  actualGstEnabled?: boolean;
  actualGstPercent?: number;
  actualCgstAmount?: number;
  actualSgstAmount?: number;
  actualIgstAmount?: number;
  actualGstAmount?: number;
  actualHsnSac?: string;
  actualFinalAmount?: number;
  previouslyReceivedQty?: number;
  itemStatus?: 'RECEIVED' | 'PARTIALLY_RECEIVED' | 'MISSING';
  isAddedAfterCreation?: boolean;
  addedAt?: string;
  addedByUid?: string;
  addedByName?: string;
  isCustomItem?: boolean;
  stockTreatment?: PurchaseStockTreatment;
  category?: string;
  // Bill Verification Removal Metadata (original PO item & estimate remain untouched)
  removedFromBillVerification?: boolean;
  removalReason?: string;
  removedAt?: string;
  removedByUid?: string;
  removedByName?: string;
  removedOnPurchaseId?: string;
  removedOnBillNumber?: string;
}

export interface PurchaseOrderExtraBilledItem {
  itemId: string;
  itemName: string;
  unit: string;
  quantity: number;
  actualRate: number;
  hsnSac?: string;
  discountEnabled: boolean;
  discountType: DiscountType;
  discountValue: number;
  discountAmount: number;
  taxableAmount: number;
  gstEnabled: boolean;
  gstPercent: number;
  cgstAmount: number;
  sgstAmount: number;
  igstAmount: number;
  gstAmount: number;
  finalAmount: number;
  stockTreatment: PurchaseStockTreatment;
  isCustomItem: boolean;
  createdInventoryMasterOnConfirm?: boolean;
  addedDuringBillVerification: true;
  addedReason?: string;
  addedByUid: string;
  addedByName: string;
  addedAt: string;
  purchaseId: string;
  billNumber: string;
}

export interface PurchaseOrderRevisionEntry {
  id: string;
  addedAt: string;
  addedByUid: string;
  addedByName: string;
  addedByRole?: string;
  poStatusAtAddition: PurchaseOrderStatus;
  itemsAddedCount: number;
  addedEstimatedAmount: number;
  items: Array<{
    itemId: string;
    itemName: string;
    unit: string;
    orderedQty: number;
    estimatedRate: number;
    estimatedAmount: number;
    hsnSac?: string;
    discountEnabled?: boolean;
    discountType?: DiscountType;
    discountValue?: number;
    discountAmount?: number;
    taxableAmount?: number;
    gstEnabled?: boolean;
    gstPercent?: number;
    gstAmount?: number;
    isCustomItem?: boolean;
  }>;
  note?: string;
}

export interface PurchaseOrderReceivingEntry {
  id: string;
  purchaseId: string;
  billNumber: string;
  billDate: string;
  receivedAt: string;
  receivedByUid: string;
  receivedByName: string;
  itemsReceivedCount: number;
  addedVerificationItemsCount?: number;
  removedVerificationItemsCount?: number;
  receivedAmount: number;
  vendorInvoiceTotal: number;
  supplyType?: GstSupplyType;
  invoicePricingMode?: ReceiveInvoicePricingMode;
  grossSubtotal?: number;
  totalDiscount?: number;
  taxableValue?: number;
  cgstTotal?: number;
  sgstTotal?: number;
  igstTotal?: number;
  totalGst?: number;
  roundOff?: number;
  poEstimatedTotal?: number;
  poVsActualDifference?: number;
  poStatusAfter: PurchaseOrderStatus;
  receiveSubmissionId?: string;
}

export interface PurchaseOrder {
  id: string;
  poNumber: string;
  vendorId: string;
  vendorName: string;
  vendorPhone?: string;
  status: PurchaseOrderStatus;
  items: PurchaseOrderItem[];
  extraBilledItems?: PurchaseOrderExtraBilledItem[];
  billVerificationAuditHistory?: BillVerificationAuditEntry[];
  itemCount?: number;
  totalEstimatedAmount?: number; // legacy support
  estimatedTotal: number;
  // PO Estimated GST, Discount & Round-Off Totals
  supplyType?: GstSupplyType;
  totalQuantity?: number;
  grossSubtotal?: number;
  totalDiscount?: number;
  taxableValue?: number;
  cgstTotal?: number;
  sgstTotal?: number;
  igstTotal?: number;
  totalGst?: number;
  roundOffMode?: RoundOffMode;
  roundOff?: number;
  actualReceivedTotal?: number;
  sentAt?: string;
  sentByUid?: string;
  sentByName?: string;
  receivedAt?: string;
  receivedByUid?: string;
  receivedByName?: string;
  whatsappMessageId?: string;
  whatsappSessionInfo?: string;
  hasPendingWhatsAppUpdate?: boolean;
  lastItemsAddedAt?: string;
  lastItemsAddedByUid?: string;
  lastItemsAddedByName?: string;
  lastUpdatedWhatsAppSentAt?: string;
  whatsappDispatchCount?: number;
  revisionHistory?: PurchaseOrderRevisionEntry[];
  receivingHistory?: PurchaseOrderReceivingEntry[];
  lockedAt?: string;
  lockedByUid?: string;
  lockedByName?: string;
  purchaseId?: string;
  invoiceId?: string;
  billNumber?: string;
  invoiceImageUrl?: string;
  invoiceImagePath?: string;
  invoiceTotal?: number;
  calculatedInvoiceTotal?: number;
  totalDifference?: number;
  lastReceiveSubmissionId?: string;
  restaurantId: string;
  createdAt: string;
  updatedAt?: string;
}

export interface NotificationItem {
  id: string;
  title: string;
  message: string;
  type: 'PRICE_HIKE' | 'LOW_STOCK' | 'EXCESS_STOCK' | 'EMERGENCY_ALERT' | 'VENDOR_DUE' | 'WASTAGE' | 'VARIANCE';
  severity: 'info' | 'warning' | 'critical';
  isRead: boolean;
  restaurantId: string;
  createdAt: string;
}

export interface AuditLog {
  id: string;
  actorUid: string;
  actorName: string;
  actorRole?: string;
  action: string;
  entity: string;
  entityId?: string;
  details?: string;
  targetEmail?: string;
  targetRole?: string;
  department?: string;
  restaurantId: string;
  createdAt: string;
}

export type SubscriptionStatus =
  | 'trialing'
  | 'active'
  | 'past_due'
  | 'cancelled'
  | 'expired'
  | 'TRIAL'
  | 'ACTIVE'
  | 'PENDING'
  | 'PAYMENT_FAILED'
  | 'HALTED'
  | 'PAUSED'
  | 'CANCELLED'
  | 'EXPIRED';

export interface SubscriptionPaymentHistoryEntry {
  paymentId: string;
  subscriptionId?: string | null;
  orderId?: string | null;
  amount: number;
  amountInPaise: number;
  currency: string;
  status: 'CAPTURED' | 'AUTHORIZED' | 'FAILED' | 'MANUAL';
  eventType: string;
  periodStart?: string | null;
  periodEnd?: string | null;
  recordedAt: string;
  failureReason?: string | null;
}

export interface Subscription {
  id: string;
  restaurantId: string;
  planId: string;
  planName?: string;
  status: SubscriptionStatus;
  startDate: string;
  trialStartDate?: string;
  trialEndDate: string;
  currentPeriodStart: string;
  currentPeriodEnd: string;
  validityDays?: number;
  gracePeriodDays?: number | null;
  gracePeriodEndsAt?: string | null;
  renewalFailedAt?: string | null;
  cancelAtPeriodEnd: boolean;
  amount: number;
  amountInPaise?: number;
  currency: string;
  billingCycle?: 'MONTHLY';
  razorpayPlanId?: string | null;
  razorpaySubscriptionId?: string | null;
  pendingRazorpaySubscriptionId?: string | null;
  razorpaySubscriptionStatus?: string | null;
  razorpayOrderId?: string | null;
  razorpayPaymentId?: string | null;
  autoPayAuthorized?: boolean;
  nextChargeAt?: string | null;
  paidCount?: number;
  processedPaymentIds?: string[];
  paymentHistory?: SubscriptionPaymentHistoryEntry[];
  lastVerifiedPaymentAt?: string;
  renewalNoticeAccepted?: boolean;
  recurringConsentAcceptedAt?: string | null;
  auditFlag?: string | null;
  lastError?: string | null;
  paymentSource?: 'RAZORPAY' | 'MANUAL' | 'TRIAL' | null;
  activationSource?: 'RAZORPAY' | 'MANUAL_ADMIN' | 'SYSTEM' | null;
  paymentMethod?: 'CASH' | 'UPI' | 'BANK_TRANSFER' | 'OTHER' | 'RAZORPAY' | null;
  manualPaymentId?: string | null;
  manualPaymentReference?: string | null;
  manualPaymentNotes?: string | null;
  manualActivatedByUid?: string | null;
  manualActivatedByEmail?: string | null;
  manualDurationMonths?: number | null;
  createdAt: string;
  updatedAt: string;
}

export type ManualPaymentMethod = 'CASH' | 'UPI' | 'BANK_TRANSFER' | 'OTHER';

export interface ManualSubscriptionPayment {
  id: string;
  customerUid: string;
  tenantId: string;
  restaurantName: string;
  customerName: string;
  customerEmail: string;
  customerPhone: string;
  amount: number;
  amountInPaise: number;
  currency: string;
  paymentMethod: ManualPaymentMethod;
  durationMonths: number;
  activationDate: string;
  effectiveStartDate: string;
  expiryDate: string;
  previousExpiryDate?: string | null;
  adminUid: string;
  adminEmail: string;
  timestamp: string;
  paymentReference: string;
  paymentNotes: string;
  activationSource: 'MANUAL_ADMIN';
  paymentSource: 'MANUAL';
  idempotencyKey: string;
}

export interface AdminTenantSummary {
  tenantId: string;
  restaurantName: string;
  ownerUid: string;
  customerName: string;
  customerEmail: string;
  customerPhone: string;
  registeredAt: string | null;
  trialStartDate: string | null;
  trialEndDate: string | null;
  status: string;
  isEntitled: boolean;
  isPaidActive: boolean;
  isTrialActive: boolean;
  isExpired: boolean;
  remainingDays: number;
  currentPeriodStart: string | null;
  currentPeriodEnd: string | null;
  effectiveExpiryDate: string | null;
  paymentSource: 'RAZORPAY' | 'MANUAL' | 'TRIAL' | 'NONE';
  activationSource: string | null;
  paymentMethod: string | null;
  razorpaySubscriptionId: string | null;
  razorpayPaymentId: string | null;
  razorpaySubscriptionStatus?: string | null;
  autoPayAuthorized?: boolean;
  cancelAtPeriodEnd?: boolean;
  nextBillingDate?: string | null;
  planName?: string | null;
  manualActivationCount: number;
  lastManualPaymentAt: string | null;
  lastManualPaymentMethod: string | null;
  lastManualAmount: number | null;
  currency: string;
  subscriptionAmount: number;
  accountStatus: 'ACTIVE' | 'DELETED';
  isDeleted: boolean;
  deletedAt: string | null;
  deletedByEmail: string | null;
  deletionReason: string | null;
  retentionUntil: string | null;
  operationalDataPurgedAt: string | null;
}

export type AdminDeletionAuditAction =
  | 'SUBSCRIPTION_CANCELLED'
  | 'SUBSCRIPTION_CANCEL_FAILED'
  | 'RESTAURANT_ACCOUNT_DELETED'
  | 'RESTAURANT_ACCOUNT_RESTORED'
  | 'RESTAURANT_OPERATIONAL_DATA_PURGED';

export interface AdminDeletionAuditLog {
  id: string;
  action: AdminDeletionAuditAction;
  adminUid: string;
  adminEmail: string;
  tenantId: string;
  restaurantName: string;
  timestamp: string;
  previousSubscriptionStatus: string;
  hadActiveSubscription: boolean;
  razorpaySubscriptionId: string | null;
  razorpaySubscriptionStatus: string | null;
  cancellationRequested: boolean;
  cancellationMode: 'IMMEDIATE' | 'END_OF_CYCLE' | null;
  cancellationResult: 'NOT_REQUESTED' | 'SUCCEEDED' | 'ALREADY_CANCELLED' | 'FAILED';
  cancellationError: string | null;
  deactivationStatus: 'NONE' | 'DEACTIVATED_STAGED' | 'RESTORED' | 'PURGED';
  permanentDeletionStatus: 'NOT_DELETED' | 'SCHEDULED_AFTER_RETENTION' | 'RESTORED' | 'OPERATIONAL_DATA_PURGED';
  retentionUntil: string | null;
  deletionReason: string;
  acknowledgedActiveSubscriptionWarning: boolean;
  acknowledgedContinuedBillingRisk: boolean;
  revokedUsersCount: number;
  purgedOperationalDocsCount: number;
  preservedFinancialRecords: boolean;
}

export interface AdminDeletionPreviewResponse {
  tenantId: string;
  restaurantName: string;
  accountStatus: 'ACTIVE' | 'DELETED';
  isDeleted: boolean;
  deletedAt: string | null;
  retentionUntil: string | null;
  operationalDataPurgedAt: string | null;
  ownerUid: string;
  ownerName: string;
  ownerEmail: string;
  ownerPhone: string;
  staffCount: number;
  activeStaffCount: number;
  hasActiveSubscription: boolean;
  hasActiveRecurringRazorpay: boolean;
  razorpayLiveChecked: boolean;
  razorpayLiveError: string | null;
  subscriptionStatus: string;
  planName: string;
  amount: number;
  currency: string;
  paymentSource: 'RAZORPAY' | 'MANUAL' | 'TRIAL' | 'NONE';
  nextBillingDate: string | null;
  currentPeriodEnd: string | null;
  trialEndDate: string | null;
  razorpaySubscriptionId: string | null;
  razorpaySubscriptionStatus: string | null;
  autoPayAuthorized: boolean;
  cancelAtPeriodEnd: boolean;
  canCancelRazorpaySubscription: boolean;
  retentionDays: number;
  checkedAt: string;
}

export interface AdminCancelSubscriptionResponse {
  ok: boolean;
  alreadyCancelled: boolean;
  tenantId: string;
  razorpaySubscriptionId: string;
  cancelMode: 'IMMEDIATE' | 'END_OF_CYCLE';
  razorpaySubscriptionStatus: string;
  subscriptionStatus: string;
  cancelAtPeriodEnd: boolean;
  autoPayAuthorized: boolean;
  currentPeriodEnd: string | null;
  message: string;
  auditLogId: string;
}

export interface AdminDeleteRestaurantResponse {
  ok: boolean;
  alreadyDeleted: boolean;
  tenantId: string;
  restaurantName: string;
  accountStatus: 'DELETED';
  deletedAt: string;
  retentionUntil: string;
  revokedUsersCount: number;
  revokedAuthorizationsCount: number;
  revokedInvitationsCount: number;
  removedAccountLinksCount: number;
  updatedRootUsersCount: number;
  hadActiveSubscription: boolean;
  subscriptionStillActive: boolean;
  preservedFinancialRecords: boolean;
  auditLogId: string;
  message: string;
}

export interface AdminRestoreRestaurantResponse {
  ok: boolean;
  tenantId: string;
  restaurantName: string;
  accountStatus: 'ACTIVE';
  restoredAt: string;
  auditLogId: string;
  message: string;
}

export interface AdminPurgeRestaurantResponse {
  ok: boolean;
  alreadyPurged: boolean;
  tenantId: string;
  restaurantName: string;
  operationalDataPurgedAt: string;
  purgedOperationalDocsCount: number;
  preservedFinancialRecords: boolean;
  auditLogId: string;
  message: string;
}

export interface AdminMonthlyRevenuePoint {
  month: string; // YYYY-MM
  label: string;
  manualRevenueInr: number;
  manualCount: number;
  razorpayRevenueInr: number;
  razorpayCount: number;
  totalRevenueInr: number;
}

export interface AdminOverviewResponse {
  admin: {
    uid: string;
    email: string;
    configuredViaEnv: boolean;
  };
  generatedAt: string;
  stats: {
    totalTenants: number;
    activePaidCount: number;
    freeTrialCount: number;
    expiredCount: number;
    manualActiveCount: number;
    deletedCount: number;
    totalManualActivations: number;
    totalManualRevenueInr: number;
    currentMonthManualRevenueInr: number;
    currentMonthTotalRevenueInr: number;
  };
  monthlyRevenue: AdminMonthlyRevenuePoint[];
  tenants: AdminTenantSummary[];
  deletedTenants: AdminTenantSummary[];
  manualPayments: ManualSubscriptionPayment[];
  deletionAuditLogs: AdminDeletionAuditLog[];
}

export interface StoreHealthScoreBreakdown {
  score: number;
  stockControlScore: number;
  excessStockScore: number;
  vendorDueScore: number;
  wastageScore: number;
  varianceScore: number;
  emergencyScore: number;
  priceHikeScore: number;
  reasons: string[];
}

export interface POSSaleRecord {
  id: string;
  billNumber: string;
  posItemName: string;
  quantity: number;
  totalAmount: number;
  saleDate: string;
  restaurantId: string;
}

export interface RecipeBOMIngredient {
  itemId: string;
  itemName: string;
  quantity: number;
  unit: string;
}

export interface RecipeBOM {
  id: string;
  posItemName: string;
  posItemCode?: string;
  ingredients: RecipeBOMIngredient[];
  restaurantId: string;
  createdAt: string;
}

export interface POSIntegrationConfig {
  provider: 'PETPOOJA' | 'EZEE' | 'CUSTOM';
  apiKey?: string;
  webhookSecret?: string;
  syncStatus: 'CONNECTED' | 'DISCONNECTED' | 'ERROR';
  lastSyncTime?: string;
}

export interface PurchasePlanItem {
  itemId: string;
  itemName: string;
  unit: string;
  currentStock: number;
  avgDailyQty: number;
  targetDays: number;
  targetStockQty: number;
  suggestedBuyQty: number;
  lastRate: number;
  estimatedCost: number;
  vendorId?: string;
  vendorName?: string;
  reason: string;
}

export type WhatsAppConnectionStatus =
  | 'CONNECTED'
  | 'NOT_CONNECTED'
  | 'ACTION_REQUIRED'
  | 'CONNECTION_ERROR'
  | 'DISCONNECTED'
  | 'CONFIGURATION_ERROR'
  | 'AUTH_ERROR'
  | 'RATE_LIMITED'
  | 'SERVER_ERROR'
  | 'UNKNOWN';

export type WhatsAppHealthStatus = 'HEALTHY' | 'DEGRADED' | 'UNHEALTHY' | 'DISCONNECTED';

export type WhatsAppWebhookStatus = 'ACTIVE' | 'INACTIVE' | 'ACTION_REQUIRED' | 'ERROR';

export type WhatsAppMessageStatus = 'QUEUED' | 'SENDING' | 'SENT' | 'DELIVERED' | 'READ' | 'FAILED';

export interface WhatsAppVerificationChecks {
  wabaVerified: boolean;
  phoneVerified: boolean;
  permissionsVerified: boolean;
  webhookSubscribed: boolean;
  webhookEndpointVerified: boolean;
}

export interface WhatsAppSettings {
  connected: boolean;
  status: WhatsAppConnectionStatus;
  businessPhoneNumber: string;
  verifiedName?: string;
  phoneNumberId: string;
  businessAccountId: string;
  businessId?: string;
  wabaName?: string;
  connectedByUid: string;
  connectedByName?: string;
  connectedAt: string;
  lastWebhookAt?: string;
  lastSuccessfulMessageAt?: string;
  healthStatus: WhatsAppHealthStatus;
  apiStatus?: WhatsAppHealthStatus;
  webhookStatus?: WhatsAppWebhookStatus;
  lastHealthCheckAt?: string;
  lastError?: string;
  actionRequiredReason?: string;
  missingRequirements?: string[];
  coexistenceMode?: boolean;
  onboardingType?: 'STANDARD_CLOUD_API' | 'WHATSAPP_BUSINESS_APP_COEXISTENCE' | 'WABA_ONLY';
  codeVerificationStatus?: string;
  qualityRating?: string;
  accountReviewStatus?: string;
  grantedPermissions?: string[];
  verificationChecks?: WhatsAppVerificationChecks;
  webhookVerifyToken?: string;
  hasCustomAccessToken?: boolean;
}

export interface WhatsAppMessageRecord {
  id: string;
  restaurantId: string;
  purchaseOrderId?: string;
  poNumber?: string;
  vendorId?: string;
  vendorName?: string;
  vendorPhone: string;
  messageId: string;
  status: WhatsAppMessageStatus;
  mediaType?: string;
  messageKind?: 'INITIAL_PO' | 'UPDATED_PO' | 'RESEND_PO';
  poRevisionTag?: string;
  messageBody: string;
  createdAt: string;
  sentAt?: string;
  deliveredAt?: string;
  readAt?: string;
  failedAt?: string;
  errorCode?: string;
  errorMessage?: string;
  isTestMessage?: boolean;
  sentByUid?: string;
  sentByName?: string;
}

