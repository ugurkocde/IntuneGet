import { NextRequest, NextResponse } from 'next/server';
import { createServerClient, isSupabaseServerConfigured } from '@/lib/supabase';
import { parseAccessToken } from '@/lib/auth-utils';
import { DEFAULT_USER_SETTINGS } from '@/types/user-settings';
import type { UserSettings, StoredUserSettingsUpdate as UserSettingsUpdate } from '@/types/user-settings';
import { isValidDefaultCompanyName, isValidInstallTitlePattern, sanitizeAssignmentGroupPatterns, sanitizePackageDefaults } from '@/lib/package-defaults';

function isBoolean(value: unknown): value is boolean {
  return typeof value === 'boolean';
}

function isThemeMode(value: unknown): value is UserSettings['theme'] {
  return value === 'light' || value === 'dark';
}

function isStoredSettings(value: unknown): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value)
  );
}

function isViewMode(value: unknown): value is UserSettings['viewMode'] {
  return value === 'grid' || value === 'list';
}

function sanitizeSettings(payload: Record<string, unknown>): UserSettingsUpdate {
  const updates: UserSettingsUpdate = {};

  if (isThemeMode(payload.theme)) {
    updates.theme = payload.theme;
  }

  if (isBoolean(payload.sidebarCollapsed)) {
    updates.sidebarCollapsed = payload.sidebarCollapsed;
  }

  if (typeof payload.selectedTenantId === 'string' || payload.selectedTenantId === null) {
    updates.selectedTenantId = payload.selectedTenantId;
  }

  if (isBoolean(payload.cartAutoOpenOnAdd)) {
    updates.cartAutoOpenOnAdd = payload.cartAutoOpenOnAdd;
  }

  if (isViewMode(payload.viewMode)) {
    updates.viewMode = payload.viewMode;
  }

  if (isBoolean(payload.quickStartDismissed)) {
    updates.quickStartDismissed = payload.quickStartDismissed;
  }

  if (isBoolean(payload.onboardingCompleted)) {
    updates.onboardingCompleted = payload.onboardingCompleted;
  }

  if (isBoolean(payload.carryOverAssignments)) {
    updates.carryOverAssignments = payload.carryOverAssignments;
  }

  if (isBoolean(payload.supersedePreviousApp)) {
    updates.supersedePreviousApp = payload.supersedePreviousApp;
  }

  if (payload.packageDefaults === null) {
    updates.packageDefaults = null;
  } else if (isStoredSettings(payload.packageDefaults)) {
    updates.packageDefaults = sanitizePackageDefaults(payload.packageDefaults);
  }

  return updates;
}

export async function GET(request: NextRequest) {
  try {
    const user = await parseAccessToken(request.headers.get('Authorization'));
    if (!user) {
      return NextResponse.json(
        { error: 'Authentication required' },
        { status: 401 }
      );
    }

    if (!isSupabaseServerConfigured()) {
      return NextResponse.json({
        settings: { ...DEFAULT_USER_SETTINGS, packageDefaults: null },
        hasStoredSettings: false,
      });
    }

    const supabase = createServerClient() as ReturnType<typeof createServerClient> & {
      from: (relation: string, ...args: unknown[]) => any;
    };

    const { data, error } = await supabase
      .from('user_settings')
      .select('settings')
      .eq('user_id', user.userId)
      .maybeSingle();

    if (error) {
      return NextResponse.json(
        { error: 'Failed to fetch user settings' },
        { status: 500 }
      );
    }

    const storedSettings = isStoredSettings(data?.settings)
      ? (data?.settings as Record<string, unknown>)
      : undefined;
    const sanitizedStoredSettings = storedSettings
      ? sanitizeSettings(storedSettings)
      : {};
    const hasStoredSettings =
      data !== null &&
      data !== undefined &&
      Object.keys(sanitizedStoredSettings).length > 0;

    const merged = {
      ...DEFAULT_USER_SETTINGS,
      packageDefaults: null,
      ...sanitizedStoredSettings,
    };

    return NextResponse.json({
      settings: merged,
      hasStoredSettings,
    });
  } catch {
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}

export async function PATCH(request: NextRequest) {
  try {
    const user = await parseAccessToken(request.headers.get('Authorization'));
    if (!user) {
      return NextResponse.json(
        { error: 'Authentication required' },
        { status: 401 }
      );
    }

    if (!isSupabaseServerConfigured()) {
      return NextResponse.json(
        { error: 'Saving user settings requires hosted services' },
        { status: 503 }
      );
    }

    const payload: unknown = await request.json();
    if (!isStoredSettings(payload) || Array.isArray(payload.packageDefaults) ||
      (payload.packageDefaults !== undefined && payload.packageDefaults !== null && !isStoredSettings(payload.packageDefaults))) {
      return NextResponse.json(
        { error: 'Settings must be a JSON object' },
        { status: 400 }
      );
    }
    if (isStoredSettings(payload.packageDefaults) &&
      payload.packageDefaults.brandingCompanyName !== undefined &&
      !isValidDefaultCompanyName(payload.packageDefaults.brandingCompanyName)) {
      return NextResponse.json(
        { error: 'Company name must be at most 128 characters without control characters.' },
        { status: 400 }
      );
    }
    const defaults = payload.packageDefaults;
    if (isStoredSettings(defaults) && defaults.installTitlePattern !== undefined &&
      !isValidInstallTitlePattern(defaults.installTitlePattern)) {
      return NextResponse.json(
        { error: 'Install title pattern must be text of at most 256 characters without control or invisible formatting characters.' },
        { status: 400 }
      );
    }
    const hasPatterns = isStoredSettings(defaults) && 'assignmentGroupPatterns' in defaults;
    if (hasPatterns && sanitizeAssignmentGroupPatterns(defaults.assignmentGroupPatterns) === null) {
      return NextResponse.json(
        { error: 'Assignment group patterns must use supported intents and contain at most 64 characters each.' },
        { status: 400 }
      );
    }

    const settingsUpdate = sanitizeSettings(payload);
    const clearingPatternsOnly = isStoredSettings(defaults) && Object.keys(defaults).length > 0 &&
      Object.keys(defaults).every(key => key === 'assignmentGroupPatterns' ||
        (key === 'installTitlePattern' && typeof defaults.installTitlePattern === 'string' && !defaults.installTitlePattern.trim()));
    if (isStoredSettings(defaults) && settingsUpdate.packageDefaults === null && !clearingPatternsOnly) {
      return NextResponse.json(
        { error: 'No valid package defaults provided. Send null to clear saved defaults.' },
        { status: 400 }
      );
    }

    if (Object.keys(settingsUpdate).length === 0) {
      return NextResponse.json(
        { error: 'No valid settings provided' },
        { status: 400 }
      );
    }

    const supabase = createServerClient() as ReturnType<typeof createServerClient> & {
      from: (relation: string, ...args: unknown[]) => any;
    };

    const { data: existingRow, error: fetchError } = await supabase
      .from('user_settings')
      .select('settings')
      .eq('user_id', user.userId)
      .maybeSingle();

    if (fetchError) {
      return NextResponse.json(
        { error: 'Failed to update user settings' },
        { status: 500 }
      );
    }

    const existingSettings = sanitizeSettings(
      isStoredSettings(existingRow?.settings)
        ? (existingRow?.settings as Record<string, unknown>)
        : {}
    );

    const mergedSettings: UserSettingsUpdate = {
      ...existingSettings,
      ...settingsUpdate,
    };

    const { data: updatedRow, error: upsertError } = await supabase
      .from('user_settings')
      .upsert(
        {
          user_id: user.userId,
          settings: mergedSettings,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'user_id' }
      )
      .select('settings')
      .single();

    if (upsertError) {
      return NextResponse.json(
        { error: 'Failed to update user settings' },
        { status: 500 }
      );
    }

    if (!updatedRow) {
      return NextResponse.json(
        { error: 'Failed to read updated user settings' },
        { status: 500 }
      );
    }

    const updatedStoredSettings = isStoredSettings(updatedRow.settings)
      ? (updatedRow.settings as Record<string, unknown>)
      : mergedSettings;
    const updatedSettings = sanitizeSettings(updatedStoredSettings);

    return NextResponse.json({
      settings: {
        ...DEFAULT_USER_SETTINGS,
        packageDefaults: null,
        ...updatedSettings,
      },
      hasStoredSettings: true,
    });
  } catch {
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}
