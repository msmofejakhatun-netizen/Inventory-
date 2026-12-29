import type { UserRole } from '../types';

export type PermissionKey =
  | 'view_dashboard'
  | 'view_inventory'
  | 'manage_inventory'
  | 'manage_barcodes'
  | 'adjust_stock'
  | 'view_purchases'
  | 'create_inward'
  | 'manage_po'
  | 'receive_po'
  | 'view_bills'
  | 'view_vendors'
  | 'manage_vendors'
  | 'view_vendor_payments'
  | 'manage_vendor_payments'
  | 'issue_stock'
  | 'view_issues'
  | 'sign_issue_receipt'
  | 'create_emergency_issue'
  | 'manage_wastage'
  | 'view_reports'
  | 'view_financials'
  | 'use_ai_assistant'
  | 'manage_departments'
  | 'manage_team'
  | 'manage_settings'
  | 'manage_integrations'
  | 'view_audit_logs'
  | 'manage_subscription';

export type RolePermissionsMap = Record<PermissionKey, boolean>;
export type CustomPermissionsMap = Partial<Record<PermissionKey, boolean>>;

export interface PermissionDefinition {
  key: PermissionKey;
  label: string;
  description: string;
  category: 'Overview' | 'Inventory' | 'Procurement & Bills' | 'Kitchen & Issues' | 'Reports & Admin';
}

export const PERMISSION_DEFINITIONS: PermissionDefinition[] = [
  {
    key: 'view_dashboard',
    label: 'View Dashboard',
    description: 'Access the main store overview and KPIs',
    category: 'Overview',
  },
  {
    key: 'view_financials',
    label: 'View Financials & Money Flow',
    description: 'View "Where Did My Money Go?", blocked cash, and cost insights',
    category: 'Overview',
  },
  {
    key: 'use_ai_assistant',
    label: 'AI Store Assistant',
    description: 'Query the AI analyst using store inventory metrics',
    category: 'Overview',
  },
  {
    key: 'view_inventory',
    label: 'View Current Stock',
    description: 'View stock levels, item details, and low-stock alerts',
    category: 'Inventory',
  },
  {
    key: 'manage_inventory',
    label: 'Manage Items & Rates',
    description: 'Create, edit, archive, or delete master inventory items',
    category: 'Inventory',
  },
  {
    key: 'manage_barcodes',
    label: 'Manage & Scan Barcodes / QR',
    description: 'Scan barcodes, register unassigned barcodes, and print labels',
    category: 'Inventory',
  },
  {
    key: 'adjust_stock',
    label: 'Physical Audit & Stock Adjustment',
    description: 'Perform physical stock counts and adjust stock levels',
    category: 'Inventory',
  },
  {
    key: 'view_purchases',
    label: 'View Purchases (Inward)',
    description: 'View recorded inward stock deliveries',
    category: 'Procurement & Bills',
  },
  {
    key: 'create_inward',
    label: 'Record Purchase Inward',
    description: 'Enter direct purchase bills and add received stock',
    category: 'Procurement & Bills',
  },
  {
    key: 'manage_po',
    label: 'Create & Send Purchase Orders',
    description: 'Create, edit, and dispatch vendor Purchase Orders',
    category: 'Procurement & Bills',
  },
  {
    key: 'receive_po',
    label: 'Receive Purchase Orders',
    description: 'Mark POs received and verify supplier delivery bills',
    category: 'Procurement & Bills',
  },
  {
    key: 'view_bills',
    label: 'View Bill Records',
    description: 'View consolidated purchase bills and invoice details',
    category: 'Procurement & Bills',
  },
  {
    key: 'view_vendors',
    label: 'View Vendors Master',
    description: 'View supplier directory and balances',
    category: 'Procurement & Bills',
  },
  {
    key: 'manage_vendors',
    label: 'Manage Vendors',
    description: 'Create, edit, or delete supplier master records',
    category: 'Procurement & Bills',
  },
  {
    key: 'view_vendor_payments',
    label: 'View Vendor Payments',
    description: 'View vendor payment ledger and settlements',
    category: 'Procurement & Bills',
  },
  {
    key: 'manage_vendor_payments',
    label: 'Record Vendor Payments',
    description: 'Record payments and reconcile supplier invoices',
    category: 'Procurement & Bills',
  },
  {
    key: 'view_issues',
    label: 'View Kitchen Issues',
    description: 'View Store-to-Kitchen stock issue history',
    category: 'Kitchen & Issues',
  },
  {
    key: 'issue_stock',
    label: 'Issue Stock & Pre-Shift',
    description: 'Issue inventory to kitchen departments and run Smart Pre-Shift',
    category: 'Kitchen & Issues',
  },
  {
    key: 'sign_issue_receipt',
    label: 'Sign Issue Receipts',
    description: 'Sign receiving confirmation for kitchen stock issues',
    category: 'Kitchen & Issues',
  },
  {
    key: 'create_emergency_issue',
    label: 'Emergency Issues',
    description: 'Submit and view mid-service emergency stock requisitions',
    category: 'Kitchen & Issues',
  },
  {
    key: 'manage_wastage',
    label: 'Wastage Register',
    description: 'Record and review spoiled, expired, or damaged stock',
    category: 'Kitchen & Issues',
  },
  {
    key: 'view_reports',
    label: 'Reports, 15-Day Planner & Exports',
    description: 'Access consumption, purchase, wastage reports and planner',
    category: 'Reports & Admin',
  },
  {
    key: 'manage_departments',
    label: 'Manage Kitchen Departments',
    description: 'Create or remove kitchen preparation departments',
    category: 'Reports & Admin',
  },
  {
    key: 'manage_team',
    label: 'Manage Team & Permissions',
    description: 'Add staff, assign roles/departments, and update access',
    category: 'Reports & Admin',
  },
  {
    key: 'manage_settings',
    label: 'Store Settings',
    description: 'Edit restaurant profile, currency, and price hike thresholds',
    category: 'Reports & Admin',
  },
  {
    key: 'manage_integrations',
    label: 'POS & WhatsApp Integrations',
    description: 'Configure POS sync and official WhatsApp Business connection',
    category: 'Reports & Admin',
  },
  {
    key: 'view_audit_logs',
    label: 'Audit Trail',
    description: 'View immutable security and operational activity logs',
    category: 'Reports & Admin',
  },
  {
    key: 'manage_subscription',
    label: 'Subscription & Billing',
    description: 'Manage STOQO billing plan and payments (Owner)',
    category: 'Reports & Admin',
  },
];

const OWNER_DEFAULTS: RolePermissionsMap = {
  view_dashboard: true,
  view_inventory: true,
  manage_inventory: true,
  manage_barcodes: true,
  adjust_stock: true,
  view_purchases: true,
  create_inward: true,
  manage_po: true,
  receive_po: true,
  view_bills: true,
  view_vendors: true,
  manage_vendors: true,
  view_vendor_payments: true,
  manage_vendor_payments: true,
  issue_stock: true,
  view_issues: true,
  sign_issue_receipt: true,
  create_emergency_issue: true,
  manage_wastage: true,
  view_reports: true,
  view_financials: true,
  use_ai_assistant: true,
  manage_departments: true,
  manage_team: true,
  manage_settings: true,
  manage_integrations: true,
  view_audit_logs: true,
  manage_subscription: true,
};

const MANAGER_DEFAULTS: RolePermissionsMap = {
  view_dashboard: true,
  view_inventory: true,
  manage_inventory: true,
  manage_barcodes: true,
  adjust_stock: true,
  view_purchases: true,
  create_inward: true,
  manage_po: true,
  receive_po: true,
  view_bills: true,
  view_vendors: true,
  manage_vendors: true,
  view_vendor_payments: true,
  manage_vendor_payments: true,
  issue_stock: true,
  view_issues: true,
  sign_issue_receipt: true,
  create_emergency_issue: true,
  manage_wastage: true,
  view_reports: true,
  view_financials: true,
  use_ai_assistant: true,
  manage_departments: true,
  manage_team: true,
  manage_settings: true,
  manage_integrations: true,
  view_audit_logs: true,
  manage_subscription: false,
};

const STOREKEEPER_DEFAULTS: RolePermissionsMap = {
  view_dashboard: true,
  view_inventory: true,
  manage_inventory: false,
  manage_barcodes: true,
  adjust_stock: true,
  view_purchases: true,
  create_inward: true,
  manage_po: true,
  receive_po: true,
  view_bills: true,
  view_vendors: false,
  manage_vendors: false,
  view_vendor_payments: false,
  manage_vendor_payments: false,
  issue_stock: true,
  view_issues: true,
  sign_issue_receipt: false,
  create_emergency_issue: true,
  manage_wastage: true,
  view_reports: false,
  view_financials: false,
  use_ai_assistant: true,
  manage_departments: false,
  manage_team: false,
  manage_settings: false,
  manage_integrations: false,
  view_audit_logs: false,
  manage_subscription: false,
};

const DEPARTMENT_STAFF_DEFAULTS: RolePermissionsMap = {
  view_dashboard: true,
  view_inventory: true,
  manage_inventory: false,
  manage_barcodes: false,
  adjust_stock: false,
  view_purchases: false,
  create_inward: false,
  manage_po: false,
  receive_po: false,
  view_bills: false,
  view_vendors: false,
  manage_vendors: false,
  view_vendor_payments: false,
  manage_vendor_payments: false,
  issue_stock: false,
  view_issues: true,
  sign_issue_receipt: true,
  create_emergency_issue: true,
  manage_wastage: false,
  view_reports: false,
  view_financials: false,
  use_ai_assistant: false,
  manage_departments: false,
  manage_team: false,
  manage_settings: false,
  manage_integrations: false,
  view_audit_logs: false,
  manage_subscription: false,
};

export const DEFAULT_ROLE_PERMISSIONS: Record<UserRole, RolePermissionsMap> = {
  OWNER: OWNER_DEFAULTS,
  MANAGER: MANAGER_DEFAULTS,
  STOREKEEPER: STOREKEEPER_DEFAULTS,
  DEPARTMENT_STAFF: DEPARTMENT_STAFF_DEFAULTS,
};

export const ROLE_LABELS: Record<UserRole, string> = {
  OWNER: 'Owner (Full Admin)',
  MANAGER: 'Manager (Operations & Reports)',
  STOREKEEPER: 'Storekeeper (Inward & Issues)',
  DEPARTMENT_STAFF: 'Department Staff (Kitchen / Receiver)',
};

export const VALID_USER_ROLES: ReadonlySet<UserRole> = new Set<UserRole>([
  'OWNER',
  'MANAGER',
  'STOREKEEPER',
  'DEPARTMENT_STAFF',
]);

export function resolveEffectivePermissions(
  role: UserRole | null | undefined,
  customPermissions?: CustomPermissionsMap | null
): RolePermissionsMap {
  if (!role || !VALID_USER_ROLES.has(role)) {
    return { ...DEPARTMENT_STAFF_DEFAULTS, view_dashboard: false, view_inventory: false, manage_barcodes: false, view_issues: false, sign_issue_receipt: false, create_emergency_issue: false };
  }
  if (role === 'OWNER') {
    return { ...OWNER_DEFAULTS };
  }
  const base = { ...DEFAULT_ROLE_PERMISSIONS[role] };
  if (customPermissions && typeof customPermissions === 'object') {
    for (const def of PERMISSION_DEFINITIONS) {
      const override = customPermissions[def.key];
      if (typeof override === 'boolean') {
        // Non-owners can never be delegated subscription ownership or team privilege beyond their role guard
        if (def.key === 'manage_subscription') continue;
        base[def.key] = override;
      }
    }
  }
  return base;
}

export function hasEffectivePermission(
  role: UserRole | null | undefined,
  customPermissions: CustomPermissionsMap | null | undefined,
  permission: PermissionKey
): boolean {
  if (!role) return false;
  if (role === 'OWNER') return true;
  const resolved = resolveEffectivePermissions(role, customPermissions);
  return resolved[permission] === true;
}

export function normalizeUserRole(rawRole?: string | null): UserRole | null {
  if (typeof rawRole !== 'string') return null;
  const normalized = rawRole.trim().toUpperCase() as UserRole;
  return VALID_USER_ROLES.has(normalized) ? normalized : null;
}

export type CanonicalMembershipStatus = 'ACTIVE' | 'INVITED' | 'SUSPENDED';

export function normalizeMembershipStatus(
  status?: string | null,
  accountStatus?: string | null
): CanonicalMembershipStatus {
  const acct = String(accountStatus || '').trim().toUpperCase();
  if (acct === 'SUSPENDED' || acct === 'INACTIVE' || acct === 'DELETED' || acct === 'REVOKED') {
    return 'SUSPENDED';
  }
  const s = String(status || '').trim().toUpperCase();
  if (s === 'INACTIVE' || s === 'SUSPENDED' || s === 'DELETED' || s === 'REVOKED') {
    return 'SUSPENDED';
  }
  if (s === 'INVITED' || s === 'PENDING' || s === 'PENDING_ACTIVATION') {
    return 'INVITED';
  }
  return 'ACTIVE';
}

export function isMembershipActiveForAccess(record?: {
  status?: string | null;
  accountStatus?: string | null;
  isActive?: boolean | null;
} | null): boolean {
  if (!record) return false;
  if (record.isActive === false) return false;
  return normalizeMembershipStatus(record.status, record.accountStatus) === 'ACTIVE';
}

export function canCallerAssignRole(
  callerRole: UserRole,
  desiredRole: UserRole
): { allowed: boolean; error?: string } {
  if (!VALID_USER_ROLES.has(desiredRole)) {
    return { allowed: false, error: 'Invalid role selected.' };
  }
  if (callerRole === 'OWNER') {
    return { allowed: true };
  }
  if (callerRole === 'MANAGER') {
    if (desiredRole === 'OWNER' || desiredRole === 'MANAGER') {
      return {
        allowed: false,
        error: 'Managers can only assign Storekeeper or Department Staff roles.',
      };
    }
    return { allowed: true };
  }
  return {
    allowed: false,
    error: 'Only Restaurant Owners or Managers can assign team roles.',
  };
}

export function canCallerManageMember(params: {
  callerRole: UserRole;
  callerUid: string;
  targetRole: UserRole;
  targetUid?: string | null;
  targetMemberId?: string;
}): { allowed: boolean; error?: string } {
  const { callerRole, callerUid, targetRole, targetUid, targetMemberId } = params;

  if (callerUid && ((targetUid && targetUid === callerUid) || (targetMemberId && targetMemberId === callerUid))) {
    return {
      allowed: false,
      error: 'You cannot modify or remove your own role or membership.',
    };
  }

  if (callerRole === 'OWNER') {
    return { allowed: true };
  }

  if (callerRole === 'MANAGER') {
    if (targetRole === 'OWNER' || targetRole === 'MANAGER') {
      return {
        allowed: false,
        error: 'Managers can only manage Storekeeper and Department Staff members.',
      };
    }
    return { allowed: true };
  }

  return {
    allowed: false,
    error: 'Only Restaurant Owners or Managers can manage team members.',
  };
}

/**
 * Only OWNER/MANAGER (or users granted `manage_inventory`) can edit/replace an existing barcode.
 */
export function canReplaceExistingBarcode(
  role: UserRole | null | undefined,
  customPermissions?: CustomPermissionsMap | null
): boolean {
  if (!role) return false;
  if (role === 'OWNER' || role === 'MANAGER') return true;
  return hasEffectivePermission(role, customPermissions, 'manage_inventory');
}

/**
 * OWNER, MANAGER, and STOREKEEPER (with `manage_barcodes`) can assign/register a barcode
 * to an item that doesn't have one yet, generate labels, and scan stock.
 */
export function canRegisterItemBarcode(
  role: UserRole | null | undefined,
  customPermissions?: CustomPermissionsMap | null
): boolean {
  if (!role) return false;
  if (role === 'OWNER' || role === 'MANAGER') return true;
  return (
    hasEffectivePermission(role, customPermissions, 'manage_barcodes') ||
    hasEffectivePermission(role, customPermissions, 'manage_inventory')
  );
}

