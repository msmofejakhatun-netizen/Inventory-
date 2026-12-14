import type { UserRole } from '../types';
import type { PermissionKey } from './rbac';
import type { NavTab } from '../components/layout/Sidebar';

export function canAccessNavTab(
  tab: NavTab,
  activeRole: UserRole | null,
  hasPermission: (permission: PermissionKey) => boolean
): boolean {
  if (!activeRole) return false;
  if (activeRole === 'OWNER') return true;

  switch (tab) {
    case 'dashboard':
      return hasPermission('view_dashboard');
    case 'stock':
      return hasPermission('view_inventory');
    case 'where_money_went':
      return hasPermission('view_financials');
    case 'purchases':
      return hasPermission('view_purchases') || hasPermission('create_inward');
    case 'purchase_orders':
      return hasPermission('manage_po') || hasPermission('receive_po');
    case 'bill_records':
      return hasPermission('view_bills');
    case 'vendors':
      return hasPermission('view_vendors');
    case 'vendor_payments':
      return hasPermission('view_vendor_payments');
    case 'smart_preshift':
      return hasPermission('issue_stock');
    case 'issues':
      return hasPermission('view_issues') || hasPermission('issue_stock');
    case 'emergency_issues':
      return hasPermission('create_emergency_issue');
    case 'wastage':
      return hasPermission('manage_wastage');
    case 'physical_audit':
      return hasPermission('adjust_stock');
    case 'ai_assistant':
      return hasPermission('use_ai_assistant');
    case '15day_planner':
      return hasPermission('view_reports');
    case 'reports':
      return hasPermission('view_reports');
    case 'pos_integration':
      return hasPermission('manage_integrations');
    case 'staff':
      return hasPermission('manage_team');
    case 'audit_logs':
      return hasPermission('view_audit_logs');
    case 'subscription':
      // Subscription billing management is strictly Owner-only
      return false;
    case 'settings':
      return (
        hasPermission('manage_settings') ||
        hasPermission('manage_departments') ||
        hasPermission('manage_team')
      );
    default:
      return false;
  }
}

export function getFirstAllowedNavTab(
  activeRole: UserRole | null,
  hasPermission: (permission: PermissionKey) => boolean
): NavTab {
  const priorityOrder: NavTab[] = [
    'dashboard',
    'issues',
    'stock',
    'emergency_issues',
    'purchases',
    'purchase_orders',
    'bill_records',
    'smart_preshift',
    'wastage',
    'physical_audit',
    'vendors',
    'vendor_payments',
    'where_money_went',
    'reports',
    '15day_planner',
    'ai_assistant',
    'staff',
    'settings',
  ];

  for (const tab of priorityOrder) {
    if (canAccessNavTab(tab, activeRole, hasPermission)) {
      return tab;
    }
  }
  return 'dashboard';
}
