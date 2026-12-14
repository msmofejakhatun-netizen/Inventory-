import React, { useEffect, useState, useMemo, useRef } from 'react';
import {
  Building2,
  Users,
  Shield,
  Plus,
  Trash2,
  Save,
  CheckCircle,
  AlertTriangle,
  UserPlus,
  AlertCircle,
  CheckCircle2,
  Loader2,
  Mail,
  Edit2,
  User as UserIcon,
  Phone,
  KeyRound,
  Search,
  RefreshCw,
  ChevronDown,
  ChevronUp,
  RotateCcw,
} from 'lucide-react';
import {
  collection,
  onSnapshot,
  doc,
  updateDoc,
  setDoc,
  deleteDoc,
} from 'firebase/firestore';
import { db } from '../firebase/config';
import { useAuth } from '../context/AuthContext';
import {
  Department,
  RestaurantUser,
  UserRole,
  StaffAuthorization,
  CustomPermissionsMap,
} from '../types';
import {
  addActiveTeamMember,
  lookupTeamMemberCandidate,
  migrateLegacyTeamMembersForRestaurant,
  MemberLookupResult,
  updateTeamMember,
  updateTeamMemberName,
  removeTeamMember,
} from '../services/restaurantService';
import { Modal } from '../components/common/Modal';
import { Badge } from '../components/common/Badge';
import { WhatsAppSettingsCard } from '../components/whatsapp/WhatsAppSettingsCard';
import { PWAInstallCard } from '../components/pwa/PWAInstallCard';
import {
  PROFILE_NAME_MAX_LENGTH,
  PROFILE_NAME_MIN_LENGTH,
  validateDisplayName,
} from '../utils/profileValidation';
import {
  CanonicalMembershipStatus,
  DEFAULT_ROLE_PERMISSIONS,
  normalizeMembershipStatus,
  PERMISSION_DEFINITIONS,
  PermissionKey,
  resolveEffectivePermissions,
  ROLE_LABELS,
} from '../utils/rbac';
import { CountryDialOption, SUPPORTED_COUNTRIES } from '../utils/phoneNormalization';
import { MemberIdentifierKind } from '../utils/accountLookup';

export interface DisplayMember {
  id: string;
  uid?: string;
  authorizationId?: string;
  name: string;
  nameUpdatedAt?: string;
  email: string;
  phone?: string;
  targetUid?: string;
  role: UserRole;
  permissions?: CustomPermissionsMap;
  departmentId: string | null;
  departmentName: string | null;
  status: CanonicalMembershipStatus;
  lastLoginAt?: string;
  isOwner: boolean;
}

function buildCustomDiffFromRole(
  role: UserRole,
  draft: Record<PermissionKey, boolean>
): CustomPermissionsMap | undefined {
  if (role === 'OWNER') return undefined;
  const defaults = DEFAULT_ROLE_PERMISSIONS[role];
  const diff: CustomPermissionsMap = {};
  for (const def of PERMISSION_DEFINITIONS) {
    if (def.key === 'manage_subscription') continue;
    if (Boolean(draft[def.key]) !== Boolean(defaults[def.key])) {
      diff[def.key] = Boolean(draft[def.key]);
    }
  }
  return Object.keys(diff).length > 0 ? diff : undefined;
}

function formatLastLogin(iso?: string): string {
  if (!iso) return 'Not signed in yet';
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return 'Not signed in yet';
  try {
    return new Date(parsed).toLocaleString(undefined, {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return new Date(parsed).toISOString().slice(0, 10);
  }
}

export const SettingsView: React.FC = () => {
  const {
    activeRestaurant,
    activeRestaurantId,
    user,
    userProfile,
    activeRole,
    hasPermission,
    updateOwnProfileName,
  } = useAuth();

  const canManageTeam = hasPermission('manage_team');
  const canManageSettings = hasPermission('manage_settings');
  const canManageDepartments = hasPermission('manage_departments');

  // My Profile (Owner / Staff Self Display Name)
  const [isEditingOwnName, setIsEditingOwnName] = useState(false);
  const [ownNameInput, setOwnNameInput] = useState(userProfile?.name || user?.displayName || '');
  const [ownNameSaving, setOwnNameSaving] = useState(false);
  const [ownNameError, setOwnNameError] = useState<string | null>(null);
  const [ownNameSuccess, setOwnNameSuccess] = useState<string | null>(null);

  // General Settings Form
  const [name, setName] = useState(activeRestaurant?.name || '');
  const [address, setAddress] = useState(activeRestaurant?.address || '');
  const [phone, setPhone] = useState(activeRestaurant?.phone || '');
  const [currencySymbol, setCurrencySymbol] = useState(activeRestaurant?.currencySymbol || '₹');
  const [priceHikeThreshold, setPriceHikeThreshold] = useState(
    activeRestaurant?.priceHikeThresholdPercent || 2.0
  );
  const [savingGeneral, setSavingGeneral] = useState(false);
  const [generalSuccess, setGeneralSuccess] = useState(false);
  const [generalError, setGeneralError] = useState<string | null>(null);

  // Departments
  const [departments, setDepartments] = useState<Department[]>([]);
  const [newDeptName, setNewDeptName] = useState('');
  const [newDeptDescription, setNewDeptDescription] = useState('');
  const [isDeptModalOpen, setIsDeptModalOpen] = useState(false);

  // Team members & Authorizations
  const [teamUsers, setTeamUsers] = useState<RestaurantUser[]>([]);
  const [authorizations, setAuthorizations] = useState<StaffAuthorization[]>([]);
  const [teamLoading, setTeamLoading] = useState(false);
  const [migratingTeam, setMigratingTeam] = useState(false);
  const migratedSessionsRef = useRef<Set<string>>(new Set());

  // Add Member Modal State
  const [isMemberModalOpen, setIsMemberModalOpen] = useState(false);
  const [identifierMode, setIdentifierMode] = useState<MemberIdentifierKind>('EMAIL');
  const [memberEmail, setMemberEmail] = useState('');
  const [memberPhone, setMemberPhone] = useState('');
  const [memberCountry, setMemberCountry] = useState<CountryDialOption['code']>('IN');
  const [memberTargetUid, setMemberTargetUid] = useState('');
  const [memberName, setMemberName] = useState('');
  const [memberRole, setMemberRole] = useState<UserRole>('DEPARTMENT_STAFF');
  const [memberDeptId, setMemberDeptId] = useState('');
  const [memberPermsDraft, setMemberPermsDraft] = useState<Record<PermissionKey, boolean>>(() =>
    resolveEffectivePermissions('DEPARTMENT_STAFF')
  );
  const [showAddPermsEditor, setShowAddPermsEditor] = useState(false);
  const [lookupChecking, setLookupChecking] = useState(false);
  const [lookupResult, setLookupResult] = useState<MemberLookupResult | null>(null);
  const [confirmExistingAccount, setConfirmExistingAccount] = useState(false);
  const [memberSaving, setMemberSaving] = useState(false);
  const [memberError, setMemberError] = useState<string | null>(null);
  const [memberSuccess, setMemberSuccess] = useState<string | null>(null);
  const [actionLoadingId, setActionLoadingId] = useState<string | null>(null);

  // Edit Member Role, Department & Granular Permissions Modal
  const [isEditModalOpen, setIsEditModalOpen] = useState(false);
  const [editingMember, setEditingMember] = useState<DisplayMember | null>(null);
  const [editRole, setEditRole] = useState<UserRole>('DEPARTMENT_STAFF');
  const [editDeptId, setEditDeptId] = useState('');
  const [editPermsDraft, setEditPermsDraft] = useState<Record<PermissionKey, boolean>>(() =>
    resolveEffectivePermissions('DEPARTMENT_STAFF')
  );
  const [editSaving, setEditSaving] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);

  // Edit Team Member Display Name Modal
  const [isEditNameModalOpen, setIsEditNameModalOpen] = useState(false);
  const [renamingMember, setRenamingMember] = useState<DisplayMember | null>(null);
  const [renameInput, setRenameInput] = useState('');
  const [renameSaving, setRenameSaving] = useState(false);
  const [renameError, setRenameError] = useState<string | null>(null);

  // Remove Member Confirmation Modal (no window.confirm)
  const [removingMember, setRemovingMember] = useState<DisplayMember | null>(null);
  const [removingSaving, setRemovingSaving] = useState(false);

  const [teamBanner, setTeamBanner] = useState<{
    type: 'success' | 'error' | 'info';
    text: string;
  } | null>(null);

  useEffect(() => {
    if (!isEditingOwnName) {
      setOwnNameInput(userProfile?.name || user?.displayName || '');
    }
  }, [userProfile?.name, user?.displayName, isEditingOwnName]);

  useEffect(() => {
    if (activeRestaurant) {
      setName(activeRestaurant.name);
      setAddress(activeRestaurant.address || '');
      setPhone(activeRestaurant.phone || '');
      setCurrencySymbol(activeRestaurant.currencySymbol || '₹');
      setPriceHikeThreshold(activeRestaurant.priceHikeThresholdPercent || 2.0);
    }
  }, [activeRestaurant]);

  useEffect(() => {
    if (!activeRestaurantId) {
      setDepartments([]);
      setTeamUsers([]);
      setAuthorizations([]);
      return;
    }

    const unsubDepts = onSnapshot(
      collection(db, 'restaurants', activeRestaurantId, 'departments'),
      (snap) => {
        setDepartments(snap.docs.map((d) => d.data() as Department));
      },
      (err) => {
        console.warn('Departments snapshot warning:', err);
      }
    );

    if (!canManageTeam) {
      setTeamUsers([]);
      setAuthorizations([]);
      return () => unsubDepts();
    }

    setTeamLoading(true);
    let loadedUsers = false;
    let loadedAuths = false;
    const maybeClearLoading = () => {
      if (loadedUsers && loadedAuths) setTeamLoading(false);
    };

    const unsubUsers = onSnapshot(
      collection(db, 'restaurants', activeRestaurantId, 'users'),
      (snap) => {
        setTeamUsers(snap.docs.map((d) => d.data() as RestaurantUser));
        loadedUsers = true;
        maybeClearLoading();
      },
      (err) => {
        console.warn('Users snapshot warning:', err);
        loadedUsers = true;
        maybeClearLoading();
      }
    );

    const unsubAuths = onSnapshot(
      collection(db, 'restaurants', activeRestaurantId, 'authorizations'),
      (snap) => {
        setAuthorizations(snap.docs.map((d) => d.data() as StaffAuthorization));
        loadedAuths = true;
        maybeClearLoading();
      },
      (err) => {
        console.warn('Authorizations snapshot warning:', err);
        loadedAuths = true;
        maybeClearLoading();
      }
    );

    return () => {
      unsubDepts();
      unsubUsers();
      unsubAuths();
    };
  }, [activeRestaurantId, canManageTeam]);

  // Safe auto-migration once per session when an Owner or Manager opens Team Settings
  useEffect(() => {
    if (!activeRestaurantId || !activeRestaurant || !user || !canManageTeam) return;
    const callerRole = (activeRole as UserRole) || 'DEPARTMENT_STAFF';
    if (callerRole !== 'OWNER' && callerRole !== 'MANAGER') return;

    const sessionKey = `${activeRestaurantId}:${user.uid}`;
    if (migratedSessionsRef.current.has(sessionKey)) return;
    migratedSessionsRef.current.add(sessionKey);

    migrateLegacyTeamMembersForRestaurant(
      activeRestaurantId,
      activeRestaurant.name,
      activeRestaurant.ownerUid,
      {
        uid: user.uid,
        name: userProfile?.name || user.displayName || 'Authorized Manager',
        role: callerRole,
      }
    )
      .then((res) => {
        const repairs =
          res.repairedUsersCount +
          res.repairedAuthorizationsCount +
          res.migratedInvitationsCount;
        if (repairs > 0) {
          setTeamBanner({
            type: 'info',
            text: `Synced & repaired ${repairs} legacy team record(s) and updated ${res.indexedLinksCount} login link(s).`,
          });
        }
      })
      .catch((err) => {
        console.warn('Non-fatal legacy team migration warning:', err);
      });
  }, [activeRestaurantId, activeRestaurant, user, userProfile?.name, activeRole, canManageTeam]);

  // Combine users and authorizations into a unified team list (Active, Invited, Suspended)
  const activeTeamMembers: DisplayMember[] = useMemo(() => {
    const map = new Map<string, DisplayMember>();

    const getIdentityKey = (candidate: {
      uid?: string | null;
      attachedUid?: string | null;
      targetUid?: string | null;
      email?: string | null;
      phone?: string | null;
      fallbackId: string;
    }): string => {
      const uid = candidate.uid || candidate.attachedUid || candidate.targetUid;
      if (uid) return `uid:${uid}`;
      if (candidate.email && candidate.email.trim()) return `email:${candidate.email.trim().toLowerCase()}`;
      if (candidate.phone && candidate.phone.trim()) return `phone:${candidate.phone.trim()}`;
      return `id:${candidate.fallbackId}`;
    };

    teamUsers.forEach((u) => {
      const key = getIdentityKey({
        uid: u.uid,
        email: u.email,
        phone: u.phone,
        fallbackId: u.uid,
      });
      const status = normalizeMembershipStatus(u.status, u.accountStatus);
      map.set(key, {
        id: u.uid,
        uid: u.uid,
        authorizationId: u.authorizationId,
        name: u.name || 'Staff Member',
        nameUpdatedAt: u.nameUpdatedAt,
        email: u.email || '',
        phone: u.phone || '',
        targetUid: u.uid,
        role: u.role,
        permissions: u.permissions,
        departmentId: u.departmentId || null,
        departmentName: u.departmentName || null,
        status,
        lastLoginAt: u.lastLoginAt,
        isOwner: u.role === 'OWNER' || u.uid === activeRestaurant?.ownerUid,
      });
    });

    authorizations.forEach((a) => {
      const keyByUid = a.attachedUid || a.targetUid ? `uid:${a.attachedUid || a.targetUid}` : null;
      const keyByEmail = a.email && a.email.trim() ? `email:${a.email.trim().toLowerCase()}` : null;
      const keyByPhone = a.phone && a.phone.trim() ? `phone:${a.phone.trim()}` : null;

      let matchedKey: string | undefined;
      for (const candidateKey of [keyByUid, keyByEmail, keyByPhone]) {
        if (candidateKey && map.has(candidateKey)) {
          matchedKey = candidateKey;
          break;
        }
      }
      if (!matchedKey && (keyByEmail || keyByPhone)) {
        for (const [k, v] of map.entries()) {
          if (keyByEmail && v.email && `email:${v.email.trim().toLowerCase()}` === keyByEmail) {
            matchedKey = k;
            break;
          }
          if (keyByPhone && v.phone && `phone:${v.phone.trim()}` === keyByPhone) {
            matchedKey = k;
            break;
          }
        }
      }

      const authStatus = normalizeMembershipStatus(a.status, a.accountStatus);

      if (!matchedKey) {
        const key = getIdentityKey({
          attachedUid: a.attachedUid,
          targetUid: a.targetUid,
          email: a.email,
          phone: a.phone,
          fallbackId: a.id,
        });
        map.set(key, {
          id: a.id,
          uid: a.attachedUid || a.targetUid,
          authorizationId: a.id,
          name: a.fullName,
          nameUpdatedAt: a.nameUpdatedAt,
          email: a.email || '',
          phone: a.phone || '',
          targetUid: a.targetUid || a.attachedUid,
          role: a.role,
          permissions: a.permissions,
          departmentId: a.departmentId || null,
          departmentName: a.departmentName || null,
          status: authStatus,
          lastLoginAt: a.lastLoginAt,
          isOwner: a.role === 'OWNER',
        });
      } else {
        const existing = map.get(matchedKey)!;
        if (!existing.authorizationId) {
          existing.authorizationId = a.id;
        }
        if (!existing.email && a.email) existing.email = a.email;
        if (!existing.phone && a.phone) existing.phone = a.phone;
        if (!existing.lastLoginAt && a.lastLoginAt) existing.lastLoginAt = a.lastLoginAt;
        if (a.nameUpdatedAt && (!existing.nameUpdatedAt || a.nameUpdatedAt > existing.nameUpdatedAt)) {
          existing.name = a.fullName;
          existing.nameUpdatedAt = a.nameUpdatedAt;
        }
        if (authStatus === 'SUSPENDED') {
          existing.status = 'SUSPENDED';
        }
        existing.role = a.role;
        existing.permissions = a.permissions ?? existing.permissions;
        if (a.departmentId !== undefined) existing.departmentId = a.departmentId;
        if (a.departmentName !== undefined) existing.departmentName = a.departmentName;
      }
    });

    const roleOrder: Record<UserRole, number> = {
      OWNER: 0,
      MANAGER: 1,
      STOREKEEPER: 2,
      DEPARTMENT_STAFF: 3,
    };

    return Array.from(map.values()).sort((a, b) => {
      const rDiff = (roleOrder[a.role] ?? 9) - (roleOrder[b.role] ?? 9);
      if (rDiff !== 0) return rDiff;
      return a.name.localeCompare(b.name);
    });
  }, [teamUsers, authorizations, activeRestaurant?.ownerUid]);

  const handleManualSyncMigration = async () => {
    if (!activeRestaurantId || !activeRestaurant || !user) return;
    setMigratingTeam(true);
    setTeamBanner(null);
    try {
      const res = await migrateLegacyTeamMembersForRestaurant(
        activeRestaurantId,
        activeRestaurant.name,
        activeRestaurant.ownerUid,
        {
          uid: user.uid,
          name: userProfile?.name || user.displayName || 'Authorized Manager',
          role: (activeRole as UserRole) || 'OWNER',
        }
      );
      setTeamBanner({
        type: 'success',
        text: `Team sync complete: ${res.repairedUsersCount + res.repairedAuthorizationsCount + res.migratedInvitationsCount} record(s) normalized, ${res.indexedLinksCount} account link(s) verified.`,
      });
    } catch (err: any) {
      setTeamBanner({
        type: 'error',
        text: err?.message || 'Unable to sync legacy team records right now.',
      });
    } finally {
      setMigratingTeam(false);
    }
  };

  const handleSaveGeneral = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeRestaurantId || !canManageSettings) return;
    setGeneralError(null);

    try {
      setSavingGeneral(true);
      const restRef = doc(db, 'restaurants', activeRestaurantId);
      await updateDoc(restRef, {
        name: name.trim(),
        address: address.trim(),
        phone: phone.trim(),
        currencySymbol: currencySymbol.trim(),
        priceHikeThresholdPercent: Number(priceHikeThreshold),
        updatedAt: new Date().toISOString(),
      });

      setGeneralSuccess(true);
      setTimeout(() => setGeneralSuccess(false), 3000);
    } catch (e: any) {
      console.error('Failed to update restaurant:', e);
      setGeneralError(e?.message || 'Permission denied or network error saving settings.');
    } finally {
      setSavingGeneral(false);
    }
  };

  const handleAddDepartment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeRestaurantId || !newDeptName.trim() || !canManageDepartments) return;

    const deptRef = doc(collection(db, 'restaurants', activeRestaurantId, 'departments'));
    const newDept: Department = {
      id: deptRef.id,
      name: newDeptName.trim(),
      description: newDeptDescription.trim(),
      restaurantId: activeRestaurantId,
      createdAt: new Date().toISOString(),
    };

    await setDoc(deptRef, newDept);
    setNewDeptName('');
    setNewDeptDescription('');
    setIsDeptModalOpen(false);
  };

  const handleDeleteDepartment = async (deptId: string) => {
    if (!activeRestaurantId || !canManageDepartments) return;
    const deptRef = doc(db, 'restaurants', activeRestaurantId, 'departments', deptId);
    await deleteDoc(deptRef);
  };

  const getPrimaryLookupInput = (): string => {
    if (identifierMode === 'EMAIL') return memberEmail.trim();
    if (identifierMode === 'PHONE') return memberPhone.trim();
    return memberTargetUid.trim();
  };

  const runAccountLookup = async (): Promise<MemberLookupResult | null> => {
    if (!activeRestaurantId) return null;
    const primaryInput = getPrimaryLookupInput();
    if (!primaryInput) {
      setMemberError(
        identifierMode === 'EMAIL'
          ? 'Please enter an email address first.'
          : identifierMode === 'PHONE'
          ? 'Please enter a phone number first.'
          : 'Please enter a Firebase User ID first.'
      );
      return null;
    }

    setLookupChecking(true);
    setMemberError(null);
    setConfirmExistingAccount(false);
    try {
      const res = await lookupTeamMemberCandidate(activeRestaurantId, {
        mode: identifierMode,
        identifier: primaryInput,
        countryCode: memberCountry,
      });
      if (!res.success) {
        setLookupResult(null);
        setMemberError(res.error || 'Could not validate this identifier.');
        return null;
      }
      setLookupResult(res);
      if (res.resolvedDisplayName && !memberName.trim()) {
        setMemberName(res.resolvedDisplayName);
      }
      return res;
    } finally {
      setLookupChecking(false);
    }
  };

  const resetAddMemberForm = () => {
    setIdentifierMode('EMAIL');
    setMemberEmail('');
    setMemberPhone('');
    setMemberCountry('IN');
    setMemberTargetUid('');
    setMemberName('');
    setMemberRole('DEPARTMENT_STAFF');
    setMemberDeptId('');
    setMemberPermsDraft(resolveEffectivePermissions('DEPARTMENT_STAFF'));
    setShowAddPermsEditor(false);
    setLookupResult(null);
    setConfirmExistingAccount(false);
    setMemberError(null);
    setMemberSuccess(null);
  };

  const handleAddTeamMember = async (e: React.FormEvent) => {
    e.preventDefault();
    setMemberError(null);
    setMemberSuccess(null);

    if (!activeRestaurantId || !activeRestaurant) {
      setMemberError('No active restaurant selected.');
      return;
    }

    if (!user || !canManageTeam) {
      setMemberError('Only authorized Owners or Managers can add team members.');
      return;
    }

    if (!memberName.trim() || memberName.trim().length < 2) {
      setMemberError('Please enter a valid staff full name.');
      return;
    }

    const primaryInput = getPrimaryLookupInput();
    if (!primaryInput) {
      setMemberError('Please provide an email address, phone number, or user ID.');
      return;
    }

    // Run lookup first if not already checked or if identifier changed
    let verifiedLookup = lookupResult;
    if (!verifiedLookup || verifiedLookup.identifierKind !== identifierMode) {
      verifiedLookup = await runAccountLookup();
      if (!verifiedLookup) return;
    }

    if (verifiedLookup.lookupCase === 'ALREADY_IN_RESTAURANT') {
      setMemberError('This member is already added to your restaurant.');
      return;
    }

    if (verifiedLookup.lookupCase === 'EXISTS_OTHER_RESTAURANT' && !confirmExistingAccount) {
      setMemberError(
        'Please confirm adding this existing STOQO account to your restaurant using the confirmation box below.'
      );
      return;
    }

    const callerRole = (activeRole as UserRole) || 'OWNER';

    try {
      setMemberSaving(true);
      const selectedDept = departments.find((d) => d.id === memberDeptId);
      const customPerms = buildCustomDiffFromRole(memberRole, memberPermsDraft);

      const res = await addActiveTeamMember(
        activeRestaurantId,
        activeRestaurant.name,
        {
          uid: user.uid,
          name: userProfile?.name || user.displayName || 'Authorized Manager',
          role: callerRole,
        },
        {
          fullName: memberName.trim(),
          email: memberEmail.trim() || undefined,
          phone: memberPhone.trim() || undefined,
          targetUid: memberTargetUid.trim() || undefined,
          identifierMode,
          countryCode: memberCountry,
          role: memberRole,
          permissions: customPerms,
          departmentId: memberDeptId || null,
          departmentName: selectedDept?.name || null,
          confirmExistingAccount,
        }
      );

      if (!res.success) {
        if (res.requiresExistingAccountConfirmation) {
          setLookupResult({
            success: true,
            lookupCase: 'EXISTS_OTHER_RESTAURANT',
            identifierKind: identifierMode,
            normalizedIdentifier: primaryInput,
            resolvedUid: res.resolvedUid,
            resolvedDisplayName: res.resolvedDisplayName,
            message: res.error,
          });
        }
        setMemberError(res.error || 'Unable to add team member. Please try again.');
        return;
      }

      setTeamBanner({
        type: 'success',
        text:
          res.membershipStatus === 'ACTIVE'
            ? `${memberName.trim()} added as ${memberRole} (Active immediately).`
            : `${memberName.trim()} invited as ${memberRole}. Access activates automatically on first login.`,
      });
      setTimeout(() => setTeamBanner(null), 5000);
      resetAddMemberForm();
      setIsMemberModalOpen(false);
    } catch (err: any) {
      console.error('[handleAddTeamMember] Error authorizing team member:', err);
      setMemberError(err?.message || 'Unable to add team member. Please try again.');
    } finally {
      setMemberSaving(false);
    }
  };

  const handleStartEditOwnName = () => {
    setOwnNameInput(userProfile?.name || user?.displayName || '');
    setOwnNameError(null);
    setOwnNameSuccess(null);
    setIsEditingOwnName(true);
  };

  const handleCancelEditOwnName = () => {
    setOwnNameInput(userProfile?.name || user?.displayName || '');
    setOwnNameError(null);
    setIsEditingOwnName(false);
  };

  const handleSaveOwnName = async (e: React.FormEvent) => {
    e.preventDefault();
    setOwnNameError(null);
    setOwnNameSuccess(null);

    const validation = validateDisplayName(ownNameInput);
    if (!validation.valid) {
      setOwnNameError(validation.error || 'Please enter a valid display name.');
      return;
    }

    setOwnNameSaving(true);
    try {
      const res = await updateOwnProfileName(validation.normalized);
      if (!res.success) {
        setOwnNameError(res.error || 'Unable to update display name.');
        return;
      }
      setOwnNameInput(res.normalizedName || validation.normalized);
      setIsEditingOwnName(false);
      setOwnNameSuccess('Display name updated successfully.');
      setTimeout(() => setOwnNameSuccess(null), 4000);
    } catch (err) {
      console.error('Error saving own profile name:', err);
      setOwnNameError('Unable to update display name. Please try again.');
    } finally {
      setOwnNameSaving(false);
    }
  };

  const canEditMemberName = (m: DisplayMember): boolean => {
    if (!user) return false;
    if (m.uid === user.uid || m.id === user.uid) return true;
    if (activeRole === 'OWNER') return true;
    if (activeRole === 'MANAGER') {
      return m.role === 'STOREKEEPER' || m.role === 'DEPARTMENT_STAFF';
    }
    return false;
  };

  const canManageMemberPermissions = (m: DisplayMember): boolean => {
    if (!user || m.isOwner) return false;
    if (m.id === user.uid || m.uid === user.uid) return false;
    if (activeRole === 'OWNER') return true;
    if (activeRole === 'MANAGER') {
      return m.role === 'STOREKEEPER' || m.role === 'DEPARTMENT_STAFF';
    }
    return false;
  };

  const handleOpenEditName = (m: DisplayMember) => {
    if (user && (m.uid === user.uid || m.id === user.uid)) {
      handleStartEditOwnName();
      window.scrollTo({ top: 0, behavior: 'smooth' });
      return;
    }
    setRenamingMember(m);
    setRenameInput(m.name || '');
    setRenameError(null);
    setIsEditNameModalOpen(true);
  };

  const handleSaveMemberName = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeRestaurantId || !user || !renamingMember) return;
    setRenameError(null);

    const validation = validateDisplayName(renameInput);
    if (!validation.valid) {
      setRenameError(validation.error || 'Please enter a valid display name.');
      return;
    }

    setRenameSaving(true);
    try {
      const res = await updateTeamMemberName(
        activeRestaurantId,
        renamingMember.id,
        validation.normalized,
        {
          uid: user.uid,
          name: userProfile?.name || user.displayName || 'Authorized Manager',
          role: (activeRole as UserRole) || 'OWNER',
        }
      );

      if (!res.success) {
        setRenameError(res.error || 'Failed to update staff display name.');
        return;
      }

      setTeamBanner({
        type: 'success',
        text: `Display name updated to "${res.normalizedName || validation.normalized}".`,
      });
      setTimeout(() => setTeamBanner(null), 4000);
      setIsEditNameModalOpen(false);
      setRenamingMember(null);
    } catch (err) {
      console.error('Error renaming team member:', err);
      setRenameError('Unable to update team member display name.');
    } finally {
      setRenameSaving(false);
    }
  };

  const handleOpenEdit = (m: DisplayMember) => {
    setEditingMember(m);
    setEditRole(m.role);
    setEditDeptId(m.departmentId || '');
    setEditPermsDraft(resolveEffectivePermissions(m.role, m.permissions));
    setEditError(null);
    setIsEditModalOpen(true);
  };

  const handleSaveEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeRestaurantId || !user || !editingMember) return;
    setEditError(null);
    setEditSaving(true);
    try {
      const selectedDept = departments.find((d) => d.id === editDeptId);
      const customPerms = buildCustomDiffFromRole(editRole, editPermsDraft) || {};
      const res = await updateTeamMember(
        activeRestaurantId,
        editingMember.id,
        {
          role: editRole,
          permissions: customPerms,
          departmentId: editDeptId || null,
          departmentName: selectedDept?.name || null,
        },
        {
          uid: user.uid,
          name: userProfile?.name || user.displayName || 'Authorized Manager',
          role: (activeRole as UserRole) || 'OWNER',
        }
      );
      if (!res.success) {
        setEditError(res.error || 'Failed to update member.');
        return;
      }
      setTeamBanner({
        type: 'success',
        text: `Updated role, department, and permissions for ${editingMember.name}.`,
      });
      setTimeout(() => setTeamBanner(null), 4000);
      setIsEditModalOpen(false);
      setEditingMember(null);
    } catch (err) {
      console.error('Error updating member:', err);
      setEditError('Unable to update team member.');
    } finally {
      setEditSaving(false);
    }
  };

  const handleToggleStatus = async (m: DisplayMember) => {
    if (!activeRestaurantId || !user) return;
    const isCurrentlySuspended = m.status === 'SUSPENDED';
    const nextStatus = isCurrentlySuspended
      ? m.uid
        ? 'ACTIVE'
        : 'INVITED'
      : 'SUSPENDED';

    setActionLoadingId(m.id);
    setTeamBanner(null);
    try {
      const res = await updateTeamMember(
        activeRestaurantId,
        m.id,
        {
          status: nextStatus,
          accountStatus: isCurrentlySuspended ? 'ACTIVE' : 'SUSPENDED',
        },
        {
          uid: user.uid,
          name: userProfile?.name || user.displayName || 'Authorized Manager',
          role: (activeRole as UserRole) || 'OWNER',
        }
      );
      if (!res.success && res.error) {
        setTeamBanner({ type: 'error', text: res.error });
      } else {
        setTeamBanner({
          type: 'success',
          text: isCurrentlySuspended
            ? `Reactivated access for ${m.name}.`
            : `Suspended access for ${m.name}.`,
        });
        setTimeout(() => setTeamBanner(null), 4000);
      }
    } catch (err) {
      console.error('Failed to toggle member status:', err);
      setTeamBanner({ type: 'error', text: 'Unable to update member status. Please try again.' });
    } finally {
      setActionLoadingId(null);
    }
  };

  const handleConfirmRemoveMember = async () => {
    if (!activeRestaurantId || !user || !removingMember) return;
    setRemovingSaving(true);
    setActionLoadingId(removingMember.id);
    setTeamBanner(null);
    try {
      const res = await removeTeamMember(activeRestaurantId, removingMember.id, removingMember.name, {
        uid: user.uid,
        name: userProfile?.name || user.displayName || 'Authorized Manager',
        role: (activeRole as UserRole) || 'OWNER',
      });
      if (!res.success && res.error) {
        setTeamBanner({ type: 'error', text: res.error });
      } else {
        setTeamBanner({
          type: 'success',
          text: `Removed ${removingMember.name} from ${activeRestaurant?.name || 'this restaurant'}.`,
        });
        setTimeout(() => setTeamBanner(null), 4000);
      }
      setRemovingMember(null);
    } catch (err) {
      console.error('Failed to remove member:', err);
      setTeamBanner({ type: 'error', text: 'Unable to remove team member. Please try again.' });
    } finally {
      setRemovingSaving(false);
      setActionLoadingId(null);
    }
  };

  const permissionCategories: Array<{
    category: (typeof PERMISSION_DEFINITIONS)[number]['category'];
    items: (typeof PERMISSION_DEFINITIONS)[number][];
  }> = useMemo(() => {
    const order: Array<(typeof PERMISSION_DEFINITIONS)[number]['category']> = [
      'Overview',
      'Inventory',
      'Procurement & Bills',
      'Kitchen & Issues',
      'Reports & Admin',
    ];
    return order.map((cat) => ({
      category: cat,
      items: PERMISSION_DEFINITIONS.filter(
        (d) => d.category === cat && d.key !== 'manage_subscription'
      ),
    }));
  }, []);

  const renderPermissionMatrix = (
    role: UserRole,
    draft: Record<PermissionKey, boolean>,
    setDraft: React.Dispatch<React.SetStateAction<Record<PermissionKey, boolean>>>,
    disabled: boolean
  ) => {
    if (role === 'OWNER') {
      return (
        <div className="p-3 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-900 text-xs">
          Owners automatically hold full unrestricted permissions across this restaurant.
        </div>
      );
    }

    return (
      <div className="space-y-3">
        <div className="flex items-center justify-between">
          <span className="text-[11px] text-stone-500">
            Pre-filled with {role} defaults. Customize per user as needed.
          </span>
          <button
            type="button"
            disabled={disabled}
            onClick={() => setDraft(resolveEffectivePermissions(role))}
            className="inline-flex items-center gap-1 text-[11px] font-semibold text-amber-700 hover:text-amber-900 disabled:opacity-50"
          >
            <RotateCcw className="w-3 h-3" /> Reset defaults
          </button>
        </div>

        <div className="max-h-64 overflow-y-auto space-y-3 pr-1 border border-stone-200 rounded-lg p-3 bg-stone-50/50">
          {permissionCategories.map((group) => (
            <div key={group.category} className="space-y-1.5">
              <h4 className="text-[10px] font-bold uppercase tracking-wider text-stone-500 border-b border-stone-200 pb-1">
                {group.category}
              </h4>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                {group.items.map((perm) => {
                  const checked = Boolean(draft[perm.key]);
                  return (
                    <label
                      key={perm.key}
                      className={`flex items-start gap-2 p-2 rounded-lg border text-xs cursor-pointer transition-colors ${
                        checked
                          ? 'bg-white border-amber-300 text-stone-900'
                          : 'bg-stone-50 border-stone-200 text-stone-500'
                      }`}
                    >
                      <input
                        type="checkbox"
                        disabled={disabled}
                        checked={checked}
                        onChange={(e) =>
                          setDraft((prev) => ({
                            ...prev,
                            [perm.key]: e.target.checked,
                          }))
                        }
                        className="mt-0.5 rounded border-stone-300 text-amber-600 focus:ring-amber-500"
                      />
                      <span className="leading-tight">
                        <span className="font-semibold block text-[11px]">{perm.label}</span>
                        <span className="text-[10px] text-stone-400 block">{perm.description}</span>
                      </span>
                    </label>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      </div>
    );
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="bg-white rounded-xl border border-stone-200 p-6 flex items-center justify-between">
        <div>
          <h1 className="text-xl font-bold text-stone-900 tracking-tight">System Settings & Controls</h1>
          <p className="text-xs text-stone-500 mt-1">
            Configure your profile, restaurant rules, kitchen departments, staff roles, and access permissions.
          </p>
        </div>
      </div>

      {/* My Profile / Edit Name Card */}
      <div className="bg-white rounded-xl border border-stone-200 p-6 shadow-2xs space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-stone-100">
          <div className="flex items-center gap-2">
            <UserIcon className="w-4 h-4 text-[#FF5A1F]" />
            <div>
              <h2 className="text-xs font-bold text-[#0D2149] uppercase tracking-wider">
                My Profile
              </h2>
              <p className="text-[11px] text-stone-500">
                Manage your displayed full name. Login credentials and account permissions remain unchanged.
              </p>
            </div>
          </div>
          {!isEditingOwnName && (
            <button
              id="settings-edit-own-name-btn"
              type="button"
              onClick={handleStartEditOwnName}
              className="self-start sm:self-auto flex items-center gap-1.5 px-3.5 py-2 bg-[#0D2149] hover:bg-[#163268] text-white rounded-lg text-xs font-semibold transition-colors shadow-2xs min-h-[38px]"
            >
              <Edit2 className="w-3.5 h-3.5 text-[#FF5A1F]" />
              <span>Edit Name</span>
            </button>
          )}
        </div>

        {ownNameError && (
          <div className="p-3 rounded-lg bg-rose-50 border border-rose-200 text-rose-700 text-xs flex items-start gap-2">
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-rose-600" />
            <p className="font-semibold">{ownNameError}</p>
          </div>
        )}

        {ownNameSuccess && (
          <div className="p-3 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs flex items-start gap-2">
            <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5 text-emerald-600" />
            <p className="font-semibold">{ownNameSuccess}</p>
          </div>
        )}

        {isEditingOwnName ? (
          <form onSubmit={handleSaveOwnName} className="space-y-3 max-w-xl">
            <div>
              <div className="flex items-center justify-between mb-1">
                <label
                  htmlFor="settings-own-name-input"
                  className="block text-xs font-bold text-[#0D2149] uppercase tracking-wider"
                >
                  Full Display Name *
                </label>
                <span className="text-[11px] font-mono text-stone-400">
                  {ownNameInput.trim().replace(/\s+/g, ' ').length}/{PROFILE_NAME_MAX_LENGTH}
                </span>
              </div>
              <input
                id="settings-own-name-input"
                type="text"
                required
                autoFocus
                disabled={ownNameSaving}
                maxLength={PROFILE_NAME_MAX_LENGTH + 10}
                value={ownNameInput}
                onChange={(e) => {
                  setOwnNameInput(e.target.value);
                  if (ownNameError) setOwnNameError(null);
                }}
                placeholder="Enter your full name"
                className="w-full px-3 py-2 text-xs font-medium text-stone-900 border border-stone-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-[#FF5A1F]/25 focus:border-[#FF5A1F] disabled:bg-stone-100"
              />
              <p className="text-[11px] text-stone-500 mt-1">
                Must be between {PROFILE_NAME_MIN_LENGTH} and {PROFILE_NAME_MAX_LENGTH} characters.
              </p>
            </div>
            <div className="flex items-center gap-2">
              <button
                id="settings-save-own-name-btn"
                type="submit"
                disabled={ownNameSaving}
                className="flex items-center gap-1.5 px-4 py-2 bg-[#FF5A1F] hover:bg-[#e54e17] text-white text-xs font-bold rounded-lg shadow-2xs transition-colors disabled:opacity-50"
              >
                {ownNameSaving ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    <span>Saving...</span>
                  </>
                ) : (
                  <>
                    <Save className="w-3.5 h-3.5" />
                    <span>Save</span>
                  </>
                )}
              </button>
              <button
                id="settings-cancel-own-name-btn"
                type="button"
                disabled={ownNameSaving}
                onClick={handleCancelEditOwnName}
                className="px-4 py-2 text-xs font-semibold text-stone-600 hover:text-stone-900 hover:bg-stone-100 rounded-lg transition-colors disabled:opacity-50"
              >
                Cancel
              </button>
            </div>
          </form>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-4 gap-4 text-xs">
            <div className="p-3 rounded-lg bg-stone-50 border border-stone-200/80">
              <span className="text-[10px] font-bold uppercase tracking-wider text-stone-400 block">
                Display Name
              </span>
              <span className="text-sm font-bold text-[#0D2149] mt-0.5 block truncate">
                {userProfile?.name || user?.displayName || 'User'}
              </span>
            </div>
            <div className="p-3 rounded-lg bg-stone-50 border border-stone-200/80">
              <span className="text-[10px] font-bold uppercase tracking-wider text-stone-400 block">
                Login Identity
              </span>
              <span className="text-xs font-mono text-stone-700 mt-1 flex items-center gap-1.5 truncate">
                {user?.email ? (
                  <Mail className="w-3.5 h-3.5 text-stone-400 shrink-0" />
                ) : (
                  <Phone className="w-3.5 h-3.5 text-stone-400 shrink-0" />
                )}
                <span className="truncate">
                  {userProfile?.email || user?.email || userProfile?.phone || user?.phoneNumber || '—'}
                </span>
              </span>
            </div>
            <div className="p-3 rounded-lg bg-stone-50 border border-stone-200/80">
              <span className="text-[10px] font-bold uppercase tracking-wider text-stone-400 block">
                Firebase User ID
              </span>
              <span className="text-[11px] font-mono text-stone-600 mt-1 block truncate" title={user?.uid}>
                {user?.uid || '—'}
              </span>
            </div>
            <div className="p-3 rounded-lg bg-stone-50 border border-stone-200/80">
              <span className="text-[10px] font-bold uppercase tracking-wider text-stone-400 block">
                Active Role
              </span>
              <div className="mt-1">
                <Badge variant={activeRole === 'OWNER' ? 'success' : 'info'} size="sm">
                  {activeRole || 'STAFF'}
                </Badge>
              </div>
            </div>
          </div>
        )}
      </div>

      {(canManageSettings || canManageDepartments) && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          {/* General Store Configuration */}
          {canManageSettings && (
            <div className="bg-white rounded-xl border border-stone-200 p-6 shadow-2xs space-y-4">
              <div className="flex items-center gap-2 pb-3 border-b border-stone-100">
                <Building2 className="w-4 h-4 text-stone-600" />
                <h2 className="text-xs font-bold text-stone-900 uppercase tracking-wider">
                  Store Profile & Rules
                </h2>
              </div>

              {generalError && (
                <div className="p-2.5 rounded-lg bg-rose-50 border border-rose-200 text-rose-700 text-xs">
                  {generalError}
                </div>
              )}

              <form onSubmit={handleSaveGeneral} className="space-y-4 text-xs">
                <div>
                  <label className="block font-bold text-stone-700 uppercase tracking-wider mb-1">
                    Restaurant Outlet Name
                  </label>
                  <input
                    type="text"
                    required
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    className="w-full px-3 py-2 border border-stone-300 rounded-lg text-xs"
                  />
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block font-bold text-stone-700 uppercase tracking-wider mb-1">
                      Currency Symbol
                    </label>
                    <input
                      type="text"
                      value={currencySymbol}
                      onChange={(e) => setCurrencySymbol(e.target.value)}
                      className="w-full px-3 py-2 border border-stone-300 rounded-lg text-xs"
                    />
                  </div>
                  <div>
                    <label className="block font-bold text-stone-700 uppercase tracking-wider mb-1">
                      Price Hike Guard (%)
                    </label>
                    <input
                      type="number"
                      step="0.1"
                      min={0.5}
                      max={20}
                      value={priceHikeThreshold}
                      onChange={(e) => setPriceHikeThreshold(Number(e.target.value))}
                      className="w-full px-3 py-2 border border-stone-300 rounded-lg text-xs"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block font-bold text-stone-700 uppercase tracking-wider mb-1">
                      Contact Phone
                    </label>
                    <input
                      type="text"
                      value={phone}
                      onChange={(e) => setPhone(e.target.value)}
                      className="w-full px-3 py-2 border border-stone-300 rounded-lg text-xs"
                    />
                  </div>
                  <div>
                    <label className="block font-bold text-stone-700 uppercase tracking-wider mb-1">
                      Address / City
                    </label>
                    <input
                      type="text"
                      value={address}
                      onChange={(e) => setAddress(e.target.value)}
                      className="w-full px-3 py-2 border border-stone-300 rounded-lg text-xs"
                    />
                  </div>
                </div>

                <div className="pt-3 flex justify-between items-center border-t border-stone-100">
                  {generalSuccess ? (
                    <span className="text-emerald-700 font-semibold flex items-center gap-1">
                      <CheckCircle className="w-3.5 h-3.5" /> Saved successfully!
                    </span>
                  ) : (
                    <span />
                  )}

                  <button
                    type="submit"
                    disabled={savingGeneral}
                    className="flex items-center gap-1.5 px-4 py-2 bg-amber-600 hover:bg-amber-700 text-white rounded-lg font-semibold shadow-2xs transition-colors disabled:opacity-50"
                  >
                    <Save className="w-3.5 h-3.5" /> Save Changes
                  </button>
                </div>
              </form>
            </div>
          )}

          {/* Kitchen Departments Section */}
          {canManageDepartments && (
            <div className="bg-white rounded-xl border border-stone-200 p-6 shadow-2xs space-y-4">
              <div className="flex items-center justify-between pb-3 border-b border-stone-100">
                <div className="flex items-center gap-2">
                  <Shield className="w-4 h-4 text-stone-600" />
                  <h2 className="text-xs font-bold text-stone-900 uppercase tracking-wider">
                    Kitchen Departments ({departments.length})
                  </h2>
                </div>
                <button
                  onClick={() => setIsDeptModalOpen(true)}
                  className="flex items-center gap-1 text-xs font-bold text-amber-700 hover:text-amber-900"
                >
                  <Plus className="w-3.5 h-3.5" /> Add Department
                </button>
              </div>

              <div className="space-y-2 max-h-72 overflow-y-auto">
                {departments.length === 0 ? (
                  <div className="text-center py-8 text-stone-400 text-xs">
                    No departments configured. Add departments like Tandoor, Main Kitchen, Bakery, or Bar.
                  </div>
                ) : (
                  departments.map((dept) => (
                    <div
                      key={dept.id}
                      className="flex items-center justify-between p-2.5 rounded-lg border border-stone-200 bg-stone-50/50 text-xs"
                    >
                      <div>
                        <p className="font-semibold text-stone-900">{dept.name}</p>
                        <p className="text-[11px] text-stone-500">
                          {dept.description || 'Kitchen line department'}
                        </p>
                      </div>
                      <button
                        onClick={() => handleDeleteDepartment(dept.id)}
                        className="p-1.5 text-stone-400 hover:text-rose-600 rounded"
                        title="Delete Department"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  ))
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Official WhatsApp Business Platform Integration (Owner only inside component) */}
      <WhatsAppSettingsCard />

      {/* Progressive Web App & Device Installation */}
      <PWAInstallCard />

      {/* Team Members & Role Permissions */}
      {canManageTeam && (
        <div className="bg-white rounded-xl border border-stone-200 p-6 shadow-2xs space-y-5">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-stone-100">
            <div className="flex items-center gap-2">
              <Users className="w-4 h-4 text-stone-600 shrink-0" />
              <div>
                <h2 className="text-xs font-bold text-stone-900 uppercase tracking-wider">
                  Authorized Store Users & Role Hierarchy
                </h2>
                <p className="text-[11px] text-stone-500">
                  OWNER (Full control), MANAGER (Operations & reports), STOREKEEPER (Inward & issues), DEPARTMENT_STAFF (Department requisitions)
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={handleManualSyncMigration}
                disabled={migratingTeam}
                className="flex items-center gap-1.5 px-3 py-2 bg-stone-100 hover:bg-stone-200 text-stone-700 border border-stone-200 rounded-lg text-xs font-semibold transition-colors disabled:opacity-50 min-h-[38px]"
                title="Verify and repair legacy team authorizations and login links"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${migratingTeam ? 'animate-spin' : ''}`} />
                <span>{migratingTeam ? 'Syncing...' : 'Sync Legacy Members'}</span>
              </button>
              <button
                id="open-add-team-member-btn"
                type="button"
                onClick={() => {
                  resetAddMemberForm();
                  setIsMemberModalOpen(true);
                }}
                className="flex items-center gap-1.5 px-3.5 py-2 bg-stone-900 hover:bg-stone-800 text-white rounded-lg text-xs font-semibold shadow-xs transition-colors min-h-[38px]"
              >
                <UserPlus className="w-3.5 h-3.5" /> Add Team Member
              </button>
            </div>
          </div>

          <div className="space-y-3">
            {teamBanner && (
              <div
                className={`p-3 rounded-lg border text-xs flex items-start gap-2 ${
                  teamBanner.type === 'success'
                    ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                    : teamBanner.type === 'info'
                    ? 'bg-indigo-50 border-indigo-200 text-indigo-800'
                    : 'bg-rose-50 border-rose-200 text-rose-700'
                }`}
              >
                {teamBanner.type === 'success' ? (
                  <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5 text-emerald-600" />
                ) : teamBanner.type === 'info' ? (
                  <CheckCircle className="w-4 h-4 shrink-0 mt-0.5 text-indigo-600" />
                ) : (
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-rose-600" />
                )}
                <p className="font-semibold">{teamBanner.text}</p>
              </div>
            )}

            <div className="flex items-center justify-between">
              <h3 className="text-xs font-bold text-stone-700 uppercase tracking-wider tabular-nums">
                Team Members ({activeTeamMembers.length})
              </h3>
              {teamLoading && (
                <span className="inline-flex items-center gap-1.5 text-[11px] text-stone-400">
                  <Loader2 className="w-3 h-3 animate-spin" /> Loading team...
                </span>
              )}
            </div>

            <div className="overflow-x-auto border border-stone-200 rounded-lg">
              <table className="w-full text-left text-xs text-stone-600">
                <thead className="bg-stone-50 border-b border-stone-200 text-[10px] font-bold text-stone-700 uppercase tracking-wider">
                  <tr>
                    <th className="py-2.5 px-4">Member</th>
                    <th className="py-2.5 px-4">Email / Phone / UID</th>
                    <th className="py-2.5 px-4">Restaurant</th>
                    <th className="py-2.5 px-4">Role</th>
                    <th className="py-2.5 px-4">Department</th>
                    <th className="py-2.5 px-4">Status</th>
                    <th className="py-2.5 px-4">Last Login</th>
                    <th className="py-2.5 px-4 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-stone-100">
                  {activeTeamMembers.length === 0 ? (
                    <tr>
                      <td colSpan={8} className="py-8 text-center text-stone-400">
                        No team members found yet. Click &ldquo;Add Team Member&rdquo; to invite staff by Email, Phone, or User ID.
                      </td>
                    </tr>
                  ) : (
                    activeTeamMembers.map((m) => {
                      const isSelf = Boolean(user && (m.id === user.uid || m.uid === user.uid));
                      const allowEditName = canEditMemberName(m);
                      const allowManagePerms = canManageMemberPermissions(m);
                      const customCount = m.permissions
                        ? Object.keys(m.permissions).filter((k) => k !== 'manage_subscription').length
                        : 0;
                      const identifierLines = [
                        m.email ? m.email : null,
                        m.phone ? m.phone : null,
                        !m.email && !m.phone && (m.uid || m.targetUid)
                          ? `UID: ${m.uid || m.targetUid}`
                          : null,
                      ].filter(Boolean) as string[];

                      return (
                        <tr key={m.id} className="hover:bg-stone-50/60">
                          <td className="py-2.5 px-4 font-semibold text-stone-900">
                            <div className="flex items-center gap-2">
                              <div className="w-7 h-7 rounded-full bg-stone-200 flex items-center justify-center font-bold text-stone-700 text-[11px] shrink-0">
                                {m.name.charAt(0).toUpperCase()}
                              </div>
                              <div>
                                <div className="flex items-center gap-1.5">
                                  <span>{m.name}</span>
                                  {isSelf && (
                                    <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-[#0D2149]/10 text-[#0D2149]">
                                      You
                                    </span>
                                  )}
                                </div>
                                {customCount > 0 && (
                                  <span className="text-[10px] text-amber-700 font-medium">
                                    {customCount} custom permission override(s)
                                  </span>
                                )}
                              </div>
                            </div>
                          </td>
                          <td className="py-2.5 px-4 text-stone-600 font-mono text-[11px]">
                            <div className="space-y-0.5">
                              {identifierLines.length > 0 ? (
                                identifierLines.map((line, i) => (
                                  <div key={i} className="truncate max-w-[190px]" title={line}>
                                    {line}
                                  </div>
                                ))
                              ) : (
                                <span className="text-stone-400">{m.id}</span>
                              )}
                            </div>
                          </td>
                          <td className="py-2.5 px-4 text-stone-600 text-[11px] font-medium">
                            {activeRestaurant?.name || 'Active Outlet'}
                          </td>
                          <td className="py-2.5 px-4">
                            <Badge
                              variant={
                                m.role === 'OWNER'
                                  ? 'success'
                                  : m.role === 'MANAGER'
                                  ? 'info'
                                  : m.role === 'STOREKEEPER'
                                  ? 'warning'
                                  : 'neutral'
                              }
                              size="sm"
                            >
                              {m.role}
                            </Badge>
                          </td>
                          <td className="py-2.5 px-4 text-stone-500">
                            {departments.find((d) => d.id === m.departmentId)?.name ||
                              m.departmentName ||
                              'All Departments'}
                          </td>
                          <td className="py-2.5 px-4">
                            {m.status === 'ACTIVE' ? (
                              <span className="inline-flex items-center gap-1.5 text-[11px] font-bold text-emerald-800 bg-emerald-50 border border-emerald-200/80 px-2.5 py-0.5 rounded-full">
                                <span className="w-1.5 h-1.5 rounded-full bg-emerald-600" />
                                Active
                              </span>
                            ) : m.status === 'INVITED' ? (
                              <span className="inline-flex items-center gap-1.5 text-[11px] font-bold text-amber-800 bg-amber-50 border border-amber-200/80 px-2.5 py-0.5 rounded-full">
                                <span className="w-1.5 h-1.5 rounded-full bg-amber-500" />
                                Invited
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1.5 text-[11px] font-bold text-rose-800 bg-rose-50 border border-rose-200/80 px-2.5 py-0.5 rounded-full">
                                <span className="w-1.5 h-1.5 rounded-full bg-rose-500" />
                                Suspended
                              </span>
                            )}
                          </td>
                          <td className="py-2.5 px-4 text-[11px] text-stone-500 tabular-nums whitespace-nowrap">
                            {formatLastLogin(m.lastLoginAt)}
                          </td>
                          <td className="py-2.5 px-4 text-right">
                            <div className="flex items-center justify-end gap-1.5">
                              {allowEditName && (
                                <button
                                  type="button"
                                  onClick={() => handleOpenEditName(m)}
                                  disabled={actionLoadingId === m.id}
                                  title="Edit Display Name"
                                  className="px-2 py-1 text-[11px] font-semibold text-[#0D2149] bg-stone-100 hover:bg-orange-50 hover:text-[#FF5A1F] border border-stone-200 rounded transition-colors inline-flex items-center gap-1"
                                >
                                  <Edit2 className="w-3 h-3" />
                                  <span>Rename</span>
                                </button>
                              )}
                              {allowManagePerms && (
                                <>
                                  <button
                                    type="button"
                                    onClick={() => handleOpenEdit(m)}
                                    disabled={actionLoadingId === m.id}
                                    title="Edit Role, Department & Permissions"
                                    className="px-2 py-1 text-[11px] font-semibold text-stone-700 bg-stone-100 hover:bg-stone-200 border border-stone-200 rounded transition-colors inline-flex items-center gap-1"
                                  >
                                    <Shield className="w-3 h-3" />
                                    <span>Role & Perms</span>
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => handleToggleStatus(m)}
                                    disabled={actionLoadingId === m.id}
                                    title={m.status === 'SUSPENDED' ? 'Reactivate access' : 'Suspend access'}
                                    className={`px-2 py-1 text-[11px] font-semibold rounded border transition-colors ${
                                      m.status === 'SUSPENDED'
                                        ? 'text-emerald-700 bg-emerald-50/70 border-emerald-200 hover:bg-emerald-100'
                                        : 'text-amber-700 bg-amber-50/70 border-amber-200 hover:bg-amber-100'
                                    }`}
                                  >
                                    {m.status === 'SUSPENDED' ? 'Activate' : 'Suspend'}
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => setRemovingMember(m)}
                                    disabled={actionLoadingId === m.id}
                                    title="Remove team member"
                                    className="p-1.5 text-stone-400 hover:text-rose-600 hover:bg-rose-50 rounded transition-colors"
                                  >
                                    {actionLoadingId === m.id ? (
                                      <Loader2 className="w-3.5 h-3.5 animate-spin text-rose-600" />
                                    ) : (
                                      <Trash2 className="w-3.5 h-3.5" />
                                    )}
                                  </button>
                                </>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* Add Department Modal */}
      <Modal
        isOpen={isDeptModalOpen}
        onClose={() => setIsDeptModalOpen(false)}
        title="Add Kitchen Department"
        subtitle="Organize stock consumption and requisitions by preparation station"
        maxWidth="md"
      >
        <form onSubmit={handleAddDepartment} className="space-y-4">
          <div>
            <label className="block text-xs font-bold text-stone-700 uppercase tracking-wider mb-1">
              Department Name *
            </label>
            <input
              type="text"
              required
              placeholder="e.g. Tandoor / Main Gravy Section / Bar"
              value={newDeptName}
              onChange={(e) => setNewDeptName(e.target.value)}
              className="w-full px-3 py-2 text-xs border border-stone-300 rounded-lg focus:outline-none focus:border-amber-500"
            />
          </div>
          <div>
            <label className="block text-xs font-bold text-stone-700 uppercase tracking-wider mb-1">
              Description
            </label>
            <input
              type="text"
              placeholder="e.g. Clay oven, naan, tikkas and kebabs"
              value={newDeptDescription}
              onChange={(e) => setNewDeptDescription(e.target.value)}
              className="w-full px-3 py-2 text-xs border border-stone-300 rounded-lg"
            />
          </div>

          <div className="pt-3 flex justify-end gap-2 border-t border-stone-100">
            <button
              type="button"
              onClick={() => setIsDeptModalOpen(false)}
              className="px-4 py-2 text-xs font-semibold text-stone-600"
            >
              Cancel
            </button>
            <button
              type="submit"
              className="px-5 py-2 bg-amber-600 hover:bg-amber-700 text-white text-xs font-semibold rounded-lg"
            >
              Create Department
            </button>
          </div>
        </form>
      </Modal>

      {/* Add Team Member Modal (Email, Phone, or UID + Account Detection) */}
      <Modal
        isOpen={isMemberModalOpen}
        onClose={() => {
          if (!memberSaving) {
            setIsMemberModalOpen(false);
            resetAddMemberForm();
          }
        }}
        title="Add Team Member"
        subtitle={`Authorize access for ${activeRestaurant?.name || 'this restaurant'} using Email, Phone, or User ID`}
        maxWidth="lg"
      >
        <form onSubmit={handleAddTeamMember} className="space-y-4">
          {memberError && (
            <div className="p-3 rounded-lg bg-rose-50 border border-rose-200 text-rose-700 text-xs flex items-start gap-2">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-rose-600" />
              <div className="flex-1">
                <p className="font-semibold">{memberError}</p>
              </div>
            </div>
          )}

          {memberSuccess && (
            <div className="p-3 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs flex items-start gap-2">
              <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5 text-emerald-600" />
              <div className="flex-1">
                <p className="font-semibold">{memberSuccess}</p>
              </div>
            </div>
          )}

          {/* Identifier Mode Tabs */}
          <div>
            <label className="block text-xs font-bold text-stone-700 uppercase tracking-wider mb-1.5">
              Lookup & Login Method
            </label>
            <div className="grid grid-cols-3 gap-2">
              {(
                [
                  { id: 'EMAIL', label: 'Email Address', icon: Mail },
                  { id: 'PHONE', label: 'Phone OTP', icon: Phone },
                  { id: 'UID', label: 'User ID (UID)', icon: KeyRound },
                ] as const
              ).map((opt) => {
                const Icon = opt.icon;
                const active = identifierMode === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    disabled={memberSaving}
                    onClick={() => {
                      setIdentifierMode(opt.id);
                      setLookupResult(null);
                      setConfirmExistingAccount(false);
                      setMemberError(null);
                    }}
                    className={`flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg border text-xs font-semibold transition-colors min-h-[40px] ${
                      active
                        ? 'bg-[#0D2149] text-white border-[#0D2149]'
                        : 'bg-stone-50 text-stone-700 border-stone-200 hover:bg-stone-100'
                    }`}
                  >
                    <Icon className="w-3.5 h-3.5 shrink-0" />
                    <span>{opt.label}</span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Primary Identifier Input + Account Check */}
          <div>
            {identifierMode === 'EMAIL' && (
              <div>
                <label className="block text-xs font-bold text-stone-700 uppercase tracking-wider mb-1">
                  Member Email Address *
                </label>
                <div className="flex gap-2">
                  <input
                    id="member-email-input"
                    type="email"
                    required
                    disabled={memberSaving}
                    placeholder="e.g. rahul@restaurant.com"
                    value={memberEmail}
                    onChange={(e) => {
                      setMemberEmail(e.target.value);
                      setLookupResult(null);
                      setConfirmExistingAccount(false);
                    }}
                    className="flex-1 px-3 py-2 text-xs border border-stone-300 rounded-lg focus:outline-none focus:border-amber-500 disabled:bg-stone-100"
                  />
                  <button
                    id="check-member-account-btn"
                    type="button"
                    disabled={lookupChecking || memberSaving}
                    onClick={runAccountLookup}
                    className="px-3 py-2 bg-stone-100 hover:bg-stone-200 border border-stone-300 text-stone-800 rounded-lg text-xs font-semibold inline-flex items-center gap-1.5 shrink-0"
                  >
                    {lookupChecking ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Search className="w-3.5 h-3.5" />
                    )}
                    <span>Check Account</span>
                  </button>
                </div>
              </div>
            )}

            {identifierMode === 'PHONE' && (
              <div>
                <label className="block text-xs font-bold text-stone-700 uppercase tracking-wider mb-1">
                  Member Phone Number (OTP Login) *
                </label>
                <div className="flex flex-col sm:flex-row gap-2">
                  <select
                    value={memberCountry}
                    disabled={memberSaving}
                    onChange={(e) => {
                      setMemberCountry(e.target.value as CountryDialOption['code']);
                      setLookupResult(null);
                      setConfirmExistingAccount(false);
                    }}
                    className="px-2.5 py-2 text-xs border border-stone-300 rounded-lg bg-white"
                  >
                    {SUPPORTED_COUNTRIES.map((c) => (
                      <option key={c.code} value={c.code}>
                        {c.name} ({c.dialCode})
                      </option>
                    ))}
                  </select>
                  <input
                    id="member-phone-input"
                    type="tel"
                    required
                    disabled={memberSaving}
                    placeholder="e.g. 9876543210"
                    value={memberPhone}
                    onChange={(e) => {
                      setMemberPhone(e.target.value);
                      setLookupResult(null);
                      setConfirmExistingAccount(false);
                    }}
                    className="flex-1 px-3 py-2 text-xs border border-stone-300 rounded-lg focus:outline-none focus:border-amber-500 disabled:bg-stone-100"
                  />
                  <button
                    id="check-member-account-btn"
                    type="button"
                    disabled={lookupChecking || memberSaving}
                    onClick={runAccountLookup}
                    className="px-3 py-2 bg-stone-100 hover:bg-stone-200 border border-stone-300 text-stone-800 rounded-lg text-xs font-semibold inline-flex items-center gap-1.5 shrink-0"
                  >
                    {lookupChecking ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Search className="w-3.5 h-3.5" />
                    )}
                    <span>Check Account</span>
                  </button>
                </div>
              </div>
            )}

            {identifierMode === 'UID' && (
              <div>
                <label className="block text-xs font-bold text-stone-700 uppercase tracking-wider mb-1">
                  Firebase User ID (UID) *
                </label>
                <div className="flex gap-2">
                  <input
                    id="member-uid-input"
                    type="text"
                    required
                    disabled={memberSaving}
                    placeholder="Paste user's STOQO Firebase UID"
                    value={memberTargetUid}
                    onChange={(e) => {
                      setMemberTargetUid(e.target.value);
                      setLookupResult(null);
                      setConfirmExistingAccount(false);
                    }}
                    className="flex-1 px-3 py-2 text-xs font-mono border border-stone-300 rounded-lg focus:outline-none focus:border-amber-500 disabled:bg-stone-100"
                  />
                  <button
                    id="check-member-account-btn"
                    type="button"
                    disabled={lookupChecking || memberSaving}
                    onClick={runAccountLookup}
                    className="px-3 py-2 bg-stone-100 hover:bg-stone-200 border border-stone-300 text-stone-800 rounded-lg text-xs font-semibold inline-flex items-center gap-1.5 shrink-0"
                  >
                    {lookupChecking ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Search className="w-3.5 h-3.5" />
                    )}
                    <span>Check Account</span>
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* Account Detection Result Banner (Cases A / B / C) */}
          {lookupResult && (
            <div
              className={`p-3 rounded-lg border text-xs space-y-2 ${
                lookupResult.lookupCase === 'ALREADY_IN_RESTAURANT'
                  ? 'bg-rose-50 border-rose-200 text-rose-800'
                  : lookupResult.lookupCase === 'EXISTS_OTHER_RESTAURANT'
                  ? 'bg-indigo-50 border-indigo-200 text-indigo-900'
                  : 'bg-emerald-50 border-emerald-200 text-emerald-900'
              }`}
            >
              <div className="flex items-start gap-2">
                {lookupResult.lookupCase === 'ALREADY_IN_RESTAURANT' ? (
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-rose-600" />
                ) : lookupResult.lookupCase === 'EXISTS_OTHER_RESTAURANT' ? (
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-indigo-600" />
                ) : (
                  <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5 text-emerald-600" />
                )}
                <div className="space-y-1">
                  <p className="font-bold">{lookupResult.message}</p>
                  {lookupResult.resolvedDisplayName && (
                    <p className="text-[11px] opacity-85">
                      Account Holder: <strong>{lookupResult.resolvedDisplayName}</strong>
                    </p>
                  )}
                </div>
              </div>

              {lookupResult.lookupCase === 'EXISTS_OTHER_RESTAURANT' && (
                <label className="flex items-start gap-2 pt-2 border-t border-indigo-200/70 cursor-pointer">
                  <input
                    id="confirm-existing-stoqo-account-checkbox"
                    type="checkbox"
                    checked={confirmExistingAccount}
                    onChange={(e) => {
                      setConfirmExistingAccount(e.target.checked);
                      if (memberError) setMemberError(null);
                    }}
                    className="mt-0.5 rounded border-indigo-300 text-indigo-700 focus:ring-indigo-500"
                  />
                  <span className="text-[11px] font-semibold text-indigo-950">
                    Confirm: Add this existing STOQO account to {activeRestaurant?.name || 'this restaurant'} with an independent role &amp; permissions (no duplicate account will be created).
                  </span>
                </label>
              )}
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-bold text-stone-700 uppercase tracking-wider mb-1">
                Staff Full Name *
              </label>
              <input
                id="member-full-name-input"
                type="text"
                required
                disabled={memberSaving}
                placeholder="e.g. Chef Rahul Verma"
                value={memberName}
                onChange={(e) => setMemberName(e.target.value)}
                className="w-full px-3 py-2 text-xs border border-stone-300 rounded-lg focus:outline-none focus:border-amber-500 disabled:bg-stone-100"
              />
            </div>

            {identifierMode !== 'EMAIL' && (
              <div>
                <label className="block text-xs font-bold text-stone-700 uppercase tracking-wider mb-1">
                  Optional Email (Secondary)
                </label>
                <input
                  type="email"
                  disabled={memberSaving}
                  placeholder="Optional backup email"
                  value={memberEmail}
                  onChange={(e) => setMemberEmail(e.target.value)}
                  className="w-full px-3 py-2 text-xs border border-stone-300 rounded-lg focus:outline-none focus:border-amber-500 disabled:bg-stone-100"
                />
              </div>
            )}

            {identifierMode === 'EMAIL' && (
              <div>
                <label className="block text-xs font-bold text-stone-700 uppercase tracking-wider mb-1">
                  Optional Phone (Secondary)
                </label>
                <input
                  type="tel"
                  disabled={memberSaving}
                  placeholder="e.g. +919876543210"
                  value={memberPhone}
                  onChange={(e) => setMemberPhone(e.target.value)}
                  className="w-full px-3 py-2 text-xs border border-stone-300 rounded-lg focus:outline-none focus:border-amber-500 disabled:bg-stone-100"
                />
              </div>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-bold text-stone-700 uppercase tracking-wider mb-1">
                Assigned Role *
              </label>
              <select
                id="member-role-select"
                disabled={memberSaving}
                value={memberRole}
                onChange={(e) => {
                  const nextRole = e.target.value as UserRole;
                  setMemberRole(nextRole);
                  setMemberPermsDraft(resolveEffectivePermissions(nextRole));
                }}
                className="w-full px-3 py-2 text-xs border border-stone-300 rounded-lg bg-white disabled:bg-stone-100"
              >
                <option value="DEPARTMENT_STAFF">{ROLE_LABELS.DEPARTMENT_STAFF}</option>
                <option value="STOREKEEPER">{ROLE_LABELS.STOREKEEPER}</option>
                {activeRole === 'OWNER' && (
                  <>
                    <option value="MANAGER">{ROLE_LABELS.MANAGER}</option>
                    <option value="OWNER">{ROLE_LABELS.OWNER}</option>
                  </>
                )}
              </select>
            </div>

            <div>
              <label className="block text-xs font-bold text-stone-700 uppercase tracking-wider mb-1">
                Department Assigned
              </label>
              <select
                id="member-department-select"
                disabled={memberSaving}
                value={memberDeptId}
                onChange={(e) => setMemberDeptId(e.target.value)}
                className="w-full px-3 py-2 text-xs border border-stone-300 rounded-lg bg-white disabled:bg-stone-100"
              >
                <option value="">All Departments</option>
                {departments.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.name}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {/* Granular Permissions Collapsible Editor */}
          <div className="border border-stone-200 rounded-lg overflow-hidden">
            <button
              type="button"
              onClick={() => setShowAddPermsEditor((v) => !v)}
              className="w-full px-3 py-2.5 bg-stone-50 hover:bg-stone-100 flex items-center justify-between text-xs font-semibold text-stone-800"
            >
              <span className="flex items-center gap-1.5">
                <Shield className="w-3.5 h-3.5 text-amber-600" />
                Granular Module Permissions ({memberRole})
              </span>
              {showAddPermsEditor ? (
                <ChevronUp className="w-4 h-4 text-stone-500" />
              ) : (
                <ChevronDown className="w-4 h-4 text-stone-500" />
              )}
            </button>
            {showAddPermsEditor && (
              <div className="p-3 border-t border-stone-200 bg-white">
                {renderPermissionMatrix(memberRole, memberPermsDraft, setMemberPermsDraft, memberSaving)}
              </div>
            )}
          </div>

          <div className="pt-3 flex justify-end gap-2 border-t border-stone-100">
            <button
              type="button"
              disabled={memberSaving}
              onClick={() => {
                setIsMemberModalOpen(false);
                resetAddMemberForm();
              }}
              className="px-4 py-2 text-xs font-semibold text-stone-600 hover:text-stone-800 disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              id="submit-add-team-member-btn"
              type="submit"
              disabled={
                memberSaving ||
                lookupChecking ||
                lookupResult?.lookupCase === 'ALREADY_IN_RESTAURANT'
              }
              className="flex items-center gap-1.5 px-5 py-2 bg-stone-900 hover:bg-stone-800 text-white text-xs font-semibold rounded-lg disabled:opacity-50 transition-colors"
            >
              {memberSaving ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  <span>Adding Member...</span>
                </>
              ) : (
                <span>
                  {lookupResult?.lookupCase === 'EXISTS_OTHER_RESTAURANT'
                    ? 'Add Existing User to Restaurant'
                    : 'Save Team Member'}
                </span>
              )}
            </button>
          </div>
        </form>
      </Modal>

      {/* Edit Team Member Role, Department & Granular Permissions Modal */}
      <Modal
        isOpen={isEditModalOpen}
        onClose={() => {
          if (!editSaving) {
            setIsEditModalOpen(false);
            setEditingMember(null);
            setEditError(null);
          }
        }}
        title="Manage Role & Permissions"
        subtitle={
          editingMember
            ? `${editingMember.name} (${editingMember.email || editingMember.phone || editingMember.id})`
            : 'Update role, department, and granular permissions'
        }
        maxWidth="lg"
      >
        <form onSubmit={handleSaveEdit} className="space-y-4">
          {editError && (
            <div className="p-3 rounded-lg bg-rose-50 border border-rose-200 text-rose-700 text-xs flex items-start gap-2">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-rose-600" />
              <div className="flex-1">
                <p className="font-semibold">{editError}</p>
              </div>
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-bold text-stone-700 uppercase tracking-wider mb-1">
                Role
              </label>
              <select
                disabled={editSaving}
                value={editRole}
                onChange={(e) => {
                  const nextRole = e.target.value as UserRole;
                  setEditRole(nextRole);
                  setEditPermsDraft(resolveEffectivePermissions(nextRole));
                }}
                className="w-full px-3 py-2 text-xs border border-stone-300 rounded-lg bg-white disabled:bg-stone-100"
              >
                <option value="DEPARTMENT_STAFF">{ROLE_LABELS.DEPARTMENT_STAFF}</option>
                <option value="STOREKEEPER">{ROLE_LABELS.STOREKEEPER}</option>
                {activeRole === 'OWNER' && (
                  <>
                    <option value="MANAGER">{ROLE_LABELS.MANAGER}</option>
                    <option value="OWNER">{ROLE_LABELS.OWNER}</option>
                  </>
                )}
              </select>
            </div>

            <div>
              <label className="block text-xs font-bold text-stone-700 uppercase tracking-wider mb-1">
                Department Assigned
              </label>
              <select
                disabled={editSaving}
                value={editDeptId}
                onChange={(e) => setEditDeptId(e.target.value)}
                className="w-full px-3 py-2 text-xs border border-stone-300 rounded-lg bg-white disabled:bg-stone-100"
              >
                <option value="">All Departments</option>
                {departments.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.name}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div>
            <label className="block text-xs font-bold text-stone-700 uppercase tracking-wider mb-1.5">
              Granular Permissions
            </label>
            {renderPermissionMatrix(editRole, editPermsDraft, setEditPermsDraft, editSaving)}
          </div>

          <div className="pt-3 flex justify-end gap-2 border-t border-stone-100">
            <button
              type="button"
              disabled={editSaving}
              onClick={() => {
                setIsEditModalOpen(false);
                setEditingMember(null);
                setEditError(null);
              }}
              className="px-4 py-2 text-xs font-semibold text-stone-600 hover:text-stone-800 disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={editSaving}
              className="flex items-center gap-1.5 px-5 py-2 bg-stone-900 hover:bg-stone-800 text-white text-xs font-semibold rounded-lg disabled:opacity-50 transition-colors"
            >
              {editSaving ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  <span>Saving...</span>
                </>
              ) : (
                <span>Save Role & Permissions</span>
              )}
            </button>
          </div>
        </form>
      </Modal>

      {/* Edit Staff Member Display Name Modal */}
      <Modal
        id="edit-team-member-name-modal"
        isOpen={isEditNameModalOpen}
        onClose={() => {
          if (!renameSaving) {
            setIsEditNameModalOpen(false);
            setRenamingMember(null);
            setRenameError(null);
          }
        }}
        title="Edit Staff Display Name"
        subtitle={
          renamingMember
            ? `${renamingMember.email || renamingMember.phone || renamingMember.id} • ${renamingMember.role}`
            : 'Update staff member display name'
        }
        maxWidth="md"
      >
        <form onSubmit={handleSaveMemberName} className="space-y-4">
          {renameError && (
            <div className="p-3 rounded-lg bg-rose-50 border border-rose-200 text-rose-700 text-xs flex items-start gap-2">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-rose-600" />
              <p className="font-semibold">{renameError}</p>
            </div>
          )}

          <div>
            <div className="flex items-center justify-between mb-1.5">
              <label
                htmlFor="team-member-name-input"
                className="block text-xs font-bold text-[#0D2149] uppercase tracking-wider"
              >
                Staff Display Name *
              </label>
              <span className="text-[11px] font-mono text-stone-400">
                {renameInput.trim().replace(/\s+/g, ' ').length}/{PROFILE_NAME_MAX_LENGTH}
              </span>
            </div>
            <input
              id="team-member-name-input"
              type="text"
              required
              autoFocus
              disabled={renameSaving}
              maxLength={PROFILE_NAME_MAX_LENGTH + 10}
              placeholder="Enter staff member full name"
              value={renameInput}
              onChange={(e) => {
                setRenameInput(e.target.value);
                if (renameError) setRenameError(null);
              }}
              className="w-full px-3 py-2 text-xs font-medium text-stone-900 border border-stone-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-[#FF5A1F]/25 focus:border-[#FF5A1F] disabled:bg-stone-100"
            />
            <p className="text-[11px] text-stone-500 mt-1">
              Updates only the display name. Login email, phone, UID, role, and permissions remain unchanged.
            </p>
          </div>

          <div className="pt-3 flex justify-end gap-2 border-t border-stone-100">
            <button
              type="button"
              disabled={renameSaving}
              onClick={() => {
                setIsEditNameModalOpen(false);
                setRenamingMember(null);
                setRenameError(null);
              }}
              className="px-4 py-2 text-xs font-semibold text-stone-600 hover:text-stone-900 hover:bg-stone-100 rounded-lg transition-colors disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={renameSaving}
              className="flex items-center gap-1.5 px-5 py-2 bg-[#FF5A1F] hover:bg-[#e54e17] text-white text-xs font-bold rounded-lg shadow-xs disabled:opacity-50 transition-colors"
            >
              {renameSaving ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  <span>Saving...</span>
                </>
              ) : (
                <>
                  <Save className="w-3.5 h-3.5" />
                  <span>Save Name</span>
                </>
              )}
            </button>
          </div>
        </form>
      </Modal>

      {/* Remove Team Member Confirmation Modal */}
      <Modal
        isOpen={Boolean(removingMember)}
        onClose={() => {
          if (!removingSaving) setRemovingMember(null);
        }}
        title="Remove Team Member"
        subtitle={
          removingMember
            ? `Revoke access for ${removingMember.name} from ${activeRestaurant?.name || 'this restaurant'}`
            : ''
        }
        maxWidth="sm"
      >
        <div className="space-y-4 text-xs">
          <div className="p-3 rounded-lg bg-rose-50 border border-rose-200 text-rose-800 flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-rose-600" />
            <p>
              <strong>{removingMember?.name}</strong> will immediately lose access to{' '}
              <strong>{activeRestaurant?.name || 'this restaurant'}</strong>. Their STOQO user account and access to any other restaurants remain intact.
            </p>
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              disabled={removingSaving}
              onClick={() => setRemovingMember(null)}
              className="px-4 py-2 text-xs font-semibold text-stone-600 hover:bg-stone-100 rounded-lg"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={removingSaving}
              onClick={handleConfirmRemoveMember}
              className="flex items-center gap-1.5 px-4 py-2 bg-rose-600 hover:bg-rose-700 text-white text-xs font-bold rounded-lg disabled:opacity-50"
            >
              {removingSaving ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  <span>Removing...</span>
                </>
              ) : (
                <>
                  <Trash2 className="w-3.5 h-3.5" />
                  <span>Remove Access</span>
                </>
              )}
            </button>
          </div>
        </div>
      </Modal>
    </div>
  );
};
