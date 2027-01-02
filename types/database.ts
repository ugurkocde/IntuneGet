/**
 * Supabase Database Types
 * Generated types for database schema
 */

export type Json =
  | string
  | number
  | boolean
  | null
  | { [key: string]: Json | undefined }
  | Json[];

// Type for table relationships (Supabase requirement)
type GenericRelationship = {
  foreignKeyName: string;
  columns: string[];
  isOneToOne?: boolean;
  referencedRelation: string;
  referencedColumns: string[];
};

export interface Database {
  public: {
    Tables: {
      app_dependency_rewires: {
        Row: { replacement_job_id: string; parent_app_id: string; attempts: number; available_at: string; locked_parent: string | null };
        Insert: { replacement_job_id: string; parent_app_id: string; attempts?: number; available_at?: string; locked_parent?: string | null };
        Update: { attempts?: number; available_at?: string; locked_parent?: string | null };
        Relationships: GenericRelationship[];
      };
      custom_app_definitions: {
        Row: { id: string; user_id: string; tenant_id: string; definition: Json; created_at: string; updated_at: string };
        Insert: { id?: string; user_id: string; tenant_id: string; definition: Json; created_at?: string; updated_at?: string };
        Update: { definition?: Json; updated_at?: string };
        Relationships: GenericRelationship[];
      };
      qa_installer_security_holds: {
        Row: { sha256: string; malicious_verdicts: number; reason: string; first_held_at: string; verdict_at: string; next_check_at: string; checked_at: string | null; released_at: string | null; recheck_lease: string | null; recheck_lease_expires_at: string | null };
        Insert: { sha256: string; malicious_verdicts: number; first_held_at?: string; verdict_at?: string; next_check_at?: string; checked_at?: string | null; released_at?: string | null };
        Update: { malicious_verdicts?: number; verdict_at?: string; next_check_at?: string; checked_at?: string | null; released_at?: string | null };
        Relationships: GenericRelationship[];
      };
      qa_security_hold_skips: {
        Row: {
          id: string;
          job_id: string;
          tenant_id: string;
          winget_id: string;
          version: string;
          installer_sha256: string;
          actor_user_id: string;
          actor_email: string | null;
          malicious_verdicts: number | null;
          suspicious_verdicts: number | null;
          total_engines: number | null;
          analyzed_at: string | null;
          hold_reason: string | null;
          skipped_at: string;
        };
        Insert: {
          id?: string;
          job_id: string;
          tenant_id: string;
          winget_id: string;
          version: string;
          installer_sha256: string;
          actor_user_id: string;
          actor_email?: string | null;
          malicious_verdicts?: number | null;
          suspicious_verdicts?: number | null;
          total_engines?: number | null;
          analyzed_at?: string | null;
          hold_reason?: string | null;
          skipped_at?: string;
        };
        Update: never;
        Relationships: [];
      };
      catalog_file_reputation: {
        Row: { sha256: string; status: 'pending' | 'found' | 'not_found' | 'error'; malicious: number | null; suspicious: number | null; total_engines: number | null; analyzed_at: string | null; checked_at: string | null; retry_after: string; requested_at: string; priority: number };
        Insert: { sha256: string; status?: 'pending' | 'found' | 'not_found' | 'error'; malicious?: number | null; suspicious?: number | null; total_engines?: number | null; analyzed_at?: string | null; checked_at?: string | null; retry_after?: string; requested_at?: string; priority?: number };
        Update: Partial<Database['public']['Tables']['catalog_file_reputation']['Insert']>;
        Relationships: GenericRelationship[];
      };
      qa_automation_state: {
        Row: { id: string; value: Json; updated_at: string };
        Insert: { id: string; value: Json; updated_at?: string };
        Update: { value?: Json; updated_at?: string };
        Relationships: GenericRelationship[];
      };
      qa_repair_requests: {
        Row: {
          id: string; candidate_id: string; winget_id: string; version: string; architecture: string;
          failure_class: 'app_lifecycle' | 'security';
          status: 'pending' | 'in_progress' | 'requeued' | 'blocked' | 'resolved';
          prior_requeues: number; failure_summary: string | null; resolution: string | null;
          created_at: string; updated_at: string;
        };
        Insert: {
          id?: string; candidate_id: string; winget_id: string; version: string; architecture: string;
          failure_class: 'app_lifecycle' | 'security';
          status?: 'pending' | 'in_progress' | 'requeued' | 'blocked' | 'resolved';
          prior_requeues?: number; failure_summary?: string | null; resolution?: string | null;
          created_at?: string; updated_at?: string;
        };
        Update: Partial<Database['public']['Tables']['qa_repair_requests']['Insert']>;
        Relationships: GenericRelationship[];
      };
      qa_source_backoff: {
        Row: { source_key: string; failure_count: number; next_retry_at: string; last_candidate_id: string; last_attempt: number; updated_at: string };
        Insert: { source_key: string; failure_count: number; next_retry_at: string; last_candidate_id: string; last_attempt: number; updated_at?: string };
        Update: Partial<Database['public']['Tables']['qa_source_backoff']['Insert']>;
        Relationships: GenericRelationship[];
      };
      installer_health: {
        Row: {
          cache_key: string;
          winget_id: string;
          version: string;
          architecture: string;
          installer_url: string;
          expected_sha256: string;
          actual_sha256: string | null;
          status: 'checking' | 'healthy' | 'quarantined' | 'error';
          reason_code: string | null;
          reason_message: string | null;
          checked_at: string | null;
          expires_at: string | null;
          lease_expires_at: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: Omit<
          Database['public']['Tables']['installer_health']['Row'],
          'actual_sha256' | 'reason_code' | 'reason_message' | 'checked_at' |
          'expires_at' | 'lease_expires_at' | 'created_at' | 'updated_at'
        > & {
          actual_sha256?: string | null;
          reason_code?: string | null;
          reason_message?: string | null;
          checked_at?: string | null;
          expires_at?: string | null;
          lease_expires_at?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: Partial<Database['public']['Tables']['installer_health']['Insert']>;
        Relationships: GenericRelationship[];
      };
      qa_results: {
        Row: {
          winget_id: string;
          display_name: string;
          publisher: string;
          tested_version: string;
          architecture: string;
          installer_sha256: string | null;
          test_level: 'installer-preflight' | 'psadt-package';
          package_profile_sha256: string | null;
          psadt_version: string | null;
          psadt_template_sha256: string | null;
          psadt_config_sha256: string | null;
          detection_rules_sha256: string | null;
          packager_commit: string | null;
          package_content_sha256: string | null;
          outcome: string;
          tested_at_utc: string;
          overall_duration_seconds: number | null;
          installer_type: string | null;
          install_command: string;
          uninstall_command: string;
          detection: Json;
          phase_results: Json;
          changes: Json | null;
          relevant_event_count: number | null;
          environment: Json | null;
          effective_configuration: Json | null;
          test_id: string | null;
          github_run_id: string | null;
          github_run_attempt: number | null;
          qa_schema_version: number;
          virustotal_status: string | null;
          virustotal_malicious: number | null;
          virustotal_suspicious: number | null;
          virustotal_total_engines: number | null;
          virustotal_scanned_at_utc: string | null;
          synced_at: string;
        };
        Insert: {
          winget_id: string;
          display_name: string;
          publisher: string;
          tested_version: string;
          architecture: string;
          installer_sha256?: string | null;
          test_level?: 'installer-preflight' | 'psadt-package';
          package_profile_sha256?: string | null;
          psadt_version?: string | null;
          psadt_template_sha256?: string | null;
          psadt_config_sha256?: string | null;
          detection_rules_sha256?: string | null;
          packager_commit?: string | null;
          package_content_sha256?: string | null;
          outcome: string;
          tested_at_utc: string;
          overall_duration_seconds?: number | null;
          installer_type?: string | null;
          install_command: string;
          uninstall_command: string;
          detection: Json;
          phase_results: Json;
          changes?: Json | null;
          relevant_event_count?: number | null;
          environment?: Json | null;
          effective_configuration?: Json | null;
          test_id?: string | null;
          github_run_id?: string | null;
          github_run_attempt?: number | null;
          qa_schema_version?: number;
          virustotal_status?: string | null;
          virustotal_malicious?: number | null;
          virustotal_suspicious?: number | null;
          virustotal_total_engines?: number | null;
          virustotal_scanned_at_utc?: string | null;
          synced_at?: string;
        };
        Update: {
          winget_id?: string;
          display_name?: string;
          publisher?: string;
          tested_version?: string;
          architecture?: string;
          installer_sha256?: string | null;
          test_level?: 'installer-preflight' | 'psadt-package';
          package_profile_sha256?: string | null;
          psadt_version?: string | null;
          psadt_template_sha256?: string | null;
          psadt_config_sha256?: string | null;
          detection_rules_sha256?: string | null;
          packager_commit?: string | null;
          package_content_sha256?: string | null;
          outcome?: string;
          tested_at_utc?: string;
          overall_duration_seconds?: number | null;
          installer_type?: string | null;
          install_command?: string;
          uninstall_command?: string;
          detection?: Json;
          phase_results?: Json;
          changes?: Json | null;
          relevant_event_count?: number | null;
          environment?: Json | null;
          effective_configuration?: Json | null;
          test_id?: string | null;
          github_run_id?: string | null;
          github_run_attempt?: number | null;
          qa_schema_version?: number;
          virustotal_status?: string | null;
          virustotal_malicious?: number | null;
          virustotal_suspicious?: number | null;
          virustotal_total_engines?: number | null;
          virustotal_scanned_at_utc?: string | null;
          synced_at?: string;
        };
        Relationships: GenericRelationship[];
      };
      qa_recipes: {
        Row: {
          winget_id: string;
          definition_path: string;
          architecture: string;
          installer_type: string;
          active: boolean;
          updated_at: string;
        };
        Insert: {
          winget_id: string;
          definition_path: string;
          architecture: string;
          installer_type: string;
          active?: boolean;
          updated_at?: string;
        };
        Update: {
          winget_id?: string;
          definition_path?: string;
          architecture?: string;
          installer_type?: string;
          active?: boolean;
          updated_at?: string;
        };
        Relationships: GenericRelationship[];
      };
      qa_candidates: {
        Row: {
          next_retry_at: string | null;
          recovery_attempts: number;
          recovery_history: Json;
          id: string;
          winget_id: string;
          definition_path: string | null;
          version: string;
          architecture: string;
          installer_url: string;
          installer_sha256: string;
          installer_type: string;
          installer_file_name: string;
          test_config: Json;
          test_level: 'installer-preflight' | 'psadt-package';
          package_profile_sha256: string | null;
          catalog_version_at_enqueue: string | null;
          status: string;
          priority: number;
          attempts: number;
          deferred_since: string | null;
          enqueued_at: string;
          dispatched_at: string | null;
          started_at: string | null;
          finished_at: string | null;
          github_run_id: string | null;
          github_run_url: string | null;
          failure_summary: string | null;
          phase: string | null;
          phase_started_at: string | null;
          phase_updated_at: string | null;
          live_activity: Json | null;
          activity_updated_at: string | null;
          live_log: Json | null;
          log_updated_at: string | null;
          demand_source: 'customer' | 'auto_update' | 'managed' | 'operator' | 'catalog';
          updated_at: string;
        };
        Insert: {
          next_retry_at?: string | null;
          recovery_attempts?: number;
          recovery_history?: Json;
          id?: string;
          winget_id: string;
          definition_path?: string | null;
          version: string;
          architecture: string;
          installer_url: string;
          installer_sha256: string;
          installer_type: string;
          installer_file_name: string;
          test_config?: Json;
          test_level?: 'installer-preflight' | 'psadt-package';
          package_profile_sha256?: string | null;
          catalog_version_at_enqueue?: string | null;
          status?: string;
          priority?: number;
          attempts?: number;
          deferred_since?: string | null;
          enqueued_at?: string;
          dispatched_at?: string | null;
          started_at?: string | null;
          finished_at?: string | null;
          github_run_id?: string | null;
          github_run_url?: string | null;
          failure_summary?: string | null;
          phase?: string | null;
          phase_started_at?: string | null;
          phase_updated_at?: string | null;
          live_activity?: Json | null;
          activity_updated_at?: string | null;
          live_log?: Json | null;
          log_updated_at?: string | null;
          demand_source?: 'customer' | 'auto_update' | 'managed' | 'operator' | 'catalog';
          updated_at?: string;
        };
        Update: Partial<Database['public']['Tables']['qa_candidates']['Insert']>;
        Relationships: GenericRelationship[];
      };
      qa_run_durations: {
        Row: { winget_id: string; architecture: string; seconds: number; recorded_at: string };
        Insert: Database['public']['Tables']['qa_run_durations']['Row'];
        Update: Partial<Database['public']['Tables']['qa_run_durations']['Row']>;
        Relationships: GenericRelationship[];
      };
      qa_package_results: {
        Row: {
          package_profile_sha256: string;
          winget_id: string;
          display_name: string | null;
          publisher: string | null;
          tested_version: string;
          architecture: string;
          installer_sha256: string;
          outcome: 'Passed' | 'Failed';
          tested_at_utc: string;
          overall_duration_seconds: number | null;
          installer_type: string | null;
          install_command: string | null;
          uninstall_command: string | null;
          detection: Json | null;
          phase_results: Json | null;
          changes: Json | null;
          relevant_event_count: number | null;
          environment: Json | null;
          effective_configuration: Json | null;
          qa_schema_version: number | null;
          profile_kind: 'catalog-default' | 'deployment-config';
          psadt_version: string;
          psadt_template_sha256: string;
          psadt_config_sha256: string;
          detection_rules_sha256: string;
          packager_commit: string;
          package_content_sha256: string;
          github_run_id: string | null;
          github_run_url: string | null;
          virustotal_status: string | null;
          virustotal_malicious: number | null;
          virustotal_suspicious: number | null;
          virustotal_total_engines: number | null;
          virustotal_scanned_at_utc: string | null;
          synced_at: string;
        };
        Insert: Omit<Database['public']['Tables']['qa_package_results']['Row'], 'synced_at'> & {
          synced_at?: string;
        };
        Update: Partial<Database['public']['Tables']['qa_package_results']['Insert']>;
        Relationships: GenericRelationship[];
      };
      qa_package_blocks: {
        Row: {
          winget_id: string;
          version: string;
          architecture: 'x64' | 'x86' | 'arm64';
          installer_sha256: string;
          block_code:
            | 'user_scope_machine_dependencies'
            | 'user_scope_elevation_required'
            | 'machine_scope_system_profile_install'
            | 'missing_authoritative_install_identity'
            | 'failed_managed_lifecycle'
            | 'unverified_file_reputation'
            | 'trusted_installer_tuple_unavailable'
            | 'unsupported_dependency_shape'
            | 'expired_signing_certificate'
            | 'unreviewed_dependency';
          detail: string;
          observed_at: string;
          updated_at: string;
        };
        Insert: Omit<
          Database['public']['Tables']['qa_package_blocks']['Row'],
          'observed_at' | 'updated_at'
        > & {
          observed_at?: string;
          updated_at?: string;
        };
        Update: Partial<Database['public']['Tables']['qa_package_blocks']['Insert']>;
        Relationships: GenericRelationship[];
      };
      qa_catalog_reconciliations: {
        Row: {
          winget_id: string;
          catalog_version: string;
          observed_head_sha: string;
          observed_live_version: string | null;
          reason_code:
            | 'package_or_version_missing'
            | 'installer_manifest_missing'
            | 'no_compatible_vm_installer'
            | 'missing_trusted_installer_metadata'
            | 'installer_hash_quarantined'
            | 'package_compatibility_blocked';
          observed_at: string;
          updated_at: string;
        };
        Insert: Omit<
          Database['public']['Tables']['qa_catalog_reconciliations']['Row'],
          'observed_at' | 'updated_at'
        > & {
          observed_at?: string;
          updated_at?: string;
        };
        Update: Partial<
          Database['public']['Tables']['qa_catalog_reconciliations']['Insert']
        >;
        Relationships: GenericRelationship[];
      };
      curated_excluded_apps: {
        Row: {
          winget_id: string;
          reason: string;
          source: string;
          excluded_at: string;
          excluded_by: string | null;
          notes: string | null;
        };
        Insert: Omit<
          Database['public']['Tables']['curated_excluded_apps']['Row'],
          'source' | 'excluded_at' | 'excluded_by' | 'notes'
        > & {
          source?: string;
          excluded_at?: string;
          excluded_by?: string | null;
          notes?: string | null;
        };
        Update: Partial<
          Database['public']['Tables']['curated_excluded_apps']['Insert']
        >;
        Relationships: GenericRelationship[];
      };
      curated_licence_attestations: {
        Row: {
          id: string;
          tenant_id: string;
          app_id: string;
          attestation_id: string;
          attestation_version: string;
          accepted_by_user_id: string;
          accepted_by_email: string | null;
          accepted_at: string;
        };
        Insert: Omit<
          Database['public']['Tables']['curated_licence_attestations']['Row'],
          'id' | 'accepted_at'
        > & {
          id?: string;
          accepted_at?: string;
        };
        Update: Partial<
          Database['public']['Tables']['curated_licence_attestations']['Insert']
        >;
        Relationships: GenericRelationship[];
      };
      curated_infrastructure_hold_releases: {
        Row: {
          id: string; queue_id: string; verification_key: string; app_id: string; version: string;
          hold: Json; github_run_id: string; dispatched_at: string | null; finished_at: string | null;
          released_at: string; evidence: string;
        };
        Insert: {
          id?: string; queue_id: string; verification_key: string; app_id: string; version: string;
          hold: Json; github_run_id: string; dispatched_at?: string | null; finished_at?: string | null;
          released_at?: string; evidence: string;
        };
        Update: never;
        Relationships: [];
      };
      curated_verification_queue: {
        Row: {
          id: string; verification_key: string; app_id: string; version: string;
          kind: 'release' | 'config'; inputs: Json; priority: number;
          status: 'queued' | 'dispatched' | 'completed' | 'superseded' | 'held';
          hold: Json | null;
          enqueued_at: string; dispatched_at: string | null; finished_at: string | null;
          github_run_id: string | null; updated_at: string;
        };
        Insert: {
          id?: string; verification_key: string; app_id: string; version: string;
          kind: 'release' | 'config'; inputs: Json; priority?: number; status?: string;
          hold?: Json | null;
          enqueued_at?: string; dispatched_at?: string | null; finished_at?: string | null;
          github_run_id?: string | null; updated_at?: string;
        };
        Update: {
          status?: 'queued' | 'dispatched' | 'completed' | 'superseded' | 'held';
          hold?: Json | null;
          github_run_id?: string | null; dispatched_at?: string | null;
          finished_at?: string | null; updated_at?: string;
        };
        Relationships: GenericRelationship[];
      };
      curated_config_verifications: {
        Row: {
          id: string;
          release_id: string;
          app_id: string;
          winget_id: string;
          version: string;
          psadt_config_sha256: string;
          psadt_config: Json;
          status: 'requested' | 'verifying' | 'passed' | 'failed';
          github_run_id: string | null;
          execution_profile_sha256: string | null;
          packager_commit: string | null;
          failure_detail: string | null;
          tenant_id: string | null;
          requested_by_user_id: string | null;
          requested_at: string;
          updated_at: string;
          verified_at: string | null;
        };
        Insert: Pick<
          Database['public']['Tables']['curated_config_verifications']['Row'],
          'release_id' | 'app_id' | 'winget_id' | 'version' | 'psadt_config_sha256' | 'psadt_config'
        > & Partial<Database['public']['Tables']['curated_config_verifications']['Row']>;
        Update: Partial<
          Database['public']['Tables']['curated_config_verifications']['Row']
        >;
        Relationships: GenericRelationship[];
      };
      curated_qa_runs: {
        Row: {
          github_run_id: string;
          github_run_attempt: number;
          kind: 'release' | 'config';
          winget_id: string;
          app_id: string;
          display_name: string;
          publisher: string;
          tested_version: string;
          architecture: string;
          outcome: 'Passed' | 'Failed';
          tested_at_utc: string;
          candidate_id: string;
          config_verification_id: string | null;
          installer_type: string | null;
          installer_url: string | null;
          installer_sha256: string | null;
          install_command: string | null;
          uninstall_command: string | null;
          silent_args: string | null;
          detection: Json;
          phase_results: Json;
          psadt_config: Json | null;
          psadt_config_sha256: string | null;
          package_profile_sha256: string | null;
          packager_commit: string | null;
          upgrade_from_version: string | null;
          upgrade_tested: boolean | null;
          signature_status: string | null;
          signer: string | null;
          defender_status: string | null;
          defender_signature_version: string | null;
          failed_phase: string | null;
          failed_step: string | null;
          failed_message: string | null;
          failed_lifecycle: string | null;
          failed_signature: string | null;
          failed_location: string | null;
          workflow_commit: string | null;
          website_commit: string | null;
          github_run_url: string;
          synced_at: string;
        };
        Insert: Omit<Database['public']['Tables']['curated_qa_runs']['Row'], 'synced_at'> & { synced_at?: string };
        Update: Partial<Database['public']['Tables']['curated_qa_runs']['Row']>;
        Relationships: GenericRelationship[];
      };
      package_eligibility_blocks: {
        Row: {
          winget_id: string;
          block_code:
            | 'vendor_retired'
            | 'upstream_removed'
            | 'unsupported_managed_uninstall';
          detail: string;
          source_url: string;
          blocked_at: string;
          updated_at: string;
        };
        Insert: Omit<
          Database['public']['Tables']['package_eligibility_blocks']['Row'],
          'blocked_at' | 'updated_at'
        > & {
          blocked_at?: string;
          updated_at?: string;
        };
        Update: Partial<
          Database['public']['Tables']['package_eligibility_blocks']['Insert']
        >;
        Relationships: GenericRelationship[];
      };
      qa_demand_backfill_selections: {
        Row: {
          winget_id: string;
          last_selected_at: string;
        };
        Insert: {
          winget_id: string;
          last_selected_at?: string;
        };
        Update: Partial<
          Database['public']['Tables']['qa_demand_backfill_selections']['Insert']
        >;
        Relationships: GenericRelationship[];
      };
      qa_pipeline_control: {
        Row: {
          id: string;
          last_curated_dispatch_at: string;
          last_dispatch_kind: 'ordinary' | 'curated' | null;
          paused: boolean;
          reason: string | null;
          required_packager_commit: string | null;
          scheduler_packager_commit: string | null;
          scheduler_seen_at: string | null;
          updated_at: string;
          updated_by: string | null;
        };
        Insert: {
          id: string;
          paused?: boolean;
          last_curated_dispatch_at?: string;
          last_dispatch_kind?: 'ordinary' | 'curated' | null;
          reason?: string | null;
          required_packager_commit?: string | null;
          scheduler_packager_commit?: string | null;
          scheduler_seen_at?: string | null;
          updated_at?: string;
          updated_by?: string | null;
        };
        Update: Partial<Database['public']['Tables']['qa_pipeline_control']['Insert']>;
        Relationships: GenericRelationship[];
      };
      qa_poll_runs: {
        Row: {
          id: string;
          request_id: string | null;
          status: 'running' | 'succeeded' | 'partial' | 'failed';
          started_at: string;
          finished_at: string | null;
          duration_ms: number | null;
          recipe_count: number;
          checked_count: number;
          updates_found_count: number;
          queued_count: number;
          already_known_count: number;
          unavailable_count: number;
          error_count: number;
          errors: Json;
          alert_delivery: Json | null;
          base_sha: string | null;
          head_sha: string | null;
          changed_package_count: number;
          supported_changed_count: number;
          demand_backfill_requested_count: number;
          demand_backfill_count: number;
          catalog_backfill_requested_count: number;
          catalog_backfill_count: number;
          created_at: string;
        };
        Insert: {
          id?: string;
          request_id?: string | null;
          status?: 'running' | 'succeeded' | 'partial' | 'failed';
          started_at?: string;
          finished_at?: string | null;
          duration_ms?: number | null;
          recipe_count?: number;
          checked_count?: number;
          updates_found_count?: number;
          queued_count?: number;
          already_known_count?: number;
          unavailable_count?: number;
          error_count?: number;
          errors?: Json;
          alert_delivery?: Json | null;
          base_sha?: string | null;
          head_sha?: string | null;
          changed_package_count?: number;
          supported_changed_count?: number;
          demand_backfill_requested_count?: number;
          demand_backfill_count?: number;
          catalog_backfill_requested_count?: number;
          catalog_backfill_count?: number;
          created_at?: string;
        };
        Update: Partial<Database['public']['Tables']['qa_poll_runs']['Insert']>;
        Relationships: GenericRelationship[];
      };
      qa_live_sessions: {
        Row: {
          id: string; run_kind: 'curated'; queue_id: string; verification: 'release' | 'custom-settings';
          app_id: string; version: string; architecture: string; upgrade_planned: boolean; public_frames: boolean;
          github_run_id: number; github_run_attempt: number; state: 'active' | 'ended';
          end_reason: 'ended' | 'superseded' | 'dispatch_inactive' | 'expired' | null;
          phase: string | null; phase_started_at: string | null; started_at: string; heartbeat_at: string; ended_at: string | null;
          frames_cleaned_at: string | null;
        };
        Insert: {
          id?: string; run_kind?: 'curated'; queue_id: string; verification: 'release' | 'custom-settings';
          app_id: string; version: string; architecture: string; upgrade_planned: boolean; public_frames: boolean;
          github_run_id: number; github_run_attempt: number; state?: 'active' | 'ended';
          end_reason?: 'ended' | 'superseded' | 'dispatch_inactive' | 'expired' | null;
          phase?: string | null; phase_started_at?: string | null; started_at?: string; heartbeat_at?: string; ended_at?: string | null;
          frames_cleaned_at?: string | null;
        };
        Update: Partial<Database['public']['Tables']['qa_live_sessions']['Insert']>;
        Relationships: GenericRelationship[];
      };
      qa_live_session_frames: {
        Row: { session_id: string; object_path: string; sequence: number; captured_at: string; width: number; height: number; byte_size: number; updated_at: string };
        Insert: { session_id: string; object_path: string; sequence: number; captured_at: string; width: number; height: number; byte_size: number; updated_at?: string };
        Update: Partial<Database['public']['Tables']['qa_live_session_frames']['Insert']>;
        Relationships: GenericRelationship[];
      };
      qa_live_frames: {
        Row: {
          candidate_id: string;
          object_path: string;
          sequence: number;
          captured_at: string;
          width: number;
          height: number;
          byte_size: number;
          updated_at: string;
        };
        Insert: {
          candidate_id: string;
          object_path: string;
          sequence: number;
          captured_at: string;
          width: number;
          height: number;
          byte_size: number;
          updated_at?: string;
        };
        Update: Partial<Database['public']['Tables']['qa_live_frames']['Insert']>;
        Relationships: GenericRelationship[];
      };
      qa_winget_poll_state: {
        Row: {
          id: string;
          head_sha: string | null;
          github_etag: string | null;
          github_rate_limited_until: string | null;
          last_checked_at: string | null;
          updated_at: string;
        };
        Insert: {
          id: string;
          head_sha?: string | null;
          github_etag?: string | null;
          github_rate_limited_until?: string | null;
          last_checked_at?: string | null;
          updated_at?: string;
        };
        Update: Partial<Database['public']['Tables']['qa_winget_poll_state']['Insert']>;
        Relationships: GenericRelationship[];
      };
      user_profiles: {
        Row: {
          id: string;
          email: string | null;
          name: string | null;
          intune_tenant_id: string | null;
          tenant_name: string | null;
          profile_image: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id: string;
          email?: string | null;
          name?: string | null;
          intune_tenant_id?: string | null;
          tenant_name?: string | null;
          profile_image?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          email?: string | null;
          name?: string | null;
          intune_tenant_id?: string | null;
          tenant_name?: string | null;
          profile_image?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Relationships: GenericRelationship[];
      };
      app_metadata: {
        Row: {
          id: string;
          winget_id: string;
          display_name: string | null;
          publisher: string | null;
          category: string | null;
          detection_rules: Json | null;
          detection_script: string | null;
          install_command_override: string | null;
          uninstall_command_override: string | null;
          install_behavior: string;
          tested_version: string | null;
          known_issues: string | null;
          notes: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          winget_id: string;
          display_name?: string | null;
          publisher?: string | null;
          category?: string | null;
          detection_rules?: Json | null;
          detection_script?: string | null;
          install_command_override?: string | null;
          uninstall_command_override?: string | null;
          install_behavior?: string;
          tested_version?: string | null;
          known_issues?: string | null;
          notes?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          winget_id?: string;
          display_name?: string | null;
          publisher?: string | null;
          category?: string | null;
          detection_rules?: Json | null;
          detection_script?: string | null;
          install_command_override?: string | null;
          uninstall_command_override?: string | null;
          install_behavior?: string;
          tested_version?: string | null;
          known_issues?: string | null;
          notes?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Relationships: GenericRelationship[];
      };
      staged_packages: {
        Row: {
          id: string;
          user_id: string;
          winget_id: string;
          display_name: string;
          publisher: string;
          version: string;
          architecture: string | null;
          install_scope: string | null;
          installer_type: string | null;
          installer_url: string;
          installer_sha256: string;
          intunewin_url: string | null;
          intunewin_size_bytes: number | null;
          detection_rules: Json | null;
          install_command: string;
          uninstall_command: string;
          status: string;
          error_message: string | null;
          created_at: string;
          expires_at: string | null;
        };
        Insert: {
          id?: string;
          user_id: string;
          winget_id: string;
          display_name: string;
          publisher: string;
          version: string;
          architecture?: string | null;
          install_scope?: string | null;
          installer_type?: string | null;
          installer_url: string;
          installer_sha256: string;
          intunewin_url?: string | null;
          intunewin_size_bytes?: number | null;
          detection_rules?: Json | null;
          install_command: string;
          uninstall_command: string;
          status?: string;
          error_message?: string | null;
          created_at?: string;
          expires_at?: string | null;
        };
        Update: {
          id?: string;
          user_id?: string;
          winget_id?: string;
          display_name?: string;
          publisher?: string;
          version?: string;
          architecture?: string | null;
          install_scope?: string | null;
          installer_type?: string | null;
          installer_url?: string;
          installer_sha256?: string;
          intunewin_url?: string | null;
          intunewin_size_bytes?: number | null;
          detection_rules?: Json | null;
          install_command?: string;
          uninstall_command?: string;
          status?: string;
          error_message?: string | null;
          created_at?: string;
          expires_at?: string | null;
        };
        Relationships: GenericRelationship[];
      };
      upload_jobs: {
        Row: {
          id: string;
          user_id: string;
          staged_package_id: string;
          intune_app_id: string | null;
          intune_app_url: string | null;
          assigned_groups: Json | null;
          status: string;
          progress_percent: number;
          current_step: string | null;
          error_message: string | null;
          created_at: string;
          started_at: string | null;
          completed_at: string | null;
        };
        Insert: {
          id?: string;
          user_id: string;
          staged_package_id: string;
          intune_app_id?: string | null;
          intune_app_url?: string | null;
          assigned_groups?: Json | null;
          status?: string;
          progress_percent?: number;
          current_step?: string | null;
          error_message?: string | null;
          created_at?: string;
          started_at?: string | null;
          completed_at?: string | null;
        };
        Update: {
          id?: string;
          user_id?: string;
          staged_package_id?: string;
          intune_app_id?: string | null;
          intune_app_url?: string | null;
          assigned_groups?: Json | null;
          status?: string;
          progress_percent?: number;
          current_step?: string | null;
          error_message?: string | null;
          created_at?: string;
          started_at?: string | null;
          completed_at?: string | null;
        };
        Relationships: GenericRelationship[];
      };
      packaging_jobs: {
        Row: {
          id: string;
          user_id: string;
          user_email: string | null;
          tenant_id: string | null;
          winget_id: string;
          version: string;
          display_name: string;
          publisher: string | null;
          architecture: string | null;
          installer_type: string | null;
          installer_url: string | null;
          installer_sha256: string | null;
          install_command: string | null;
          uninstall_command: string | null;
          install_scope: string | null;
          silent_switches: string | null;
          detection_rules: Json | null;
          package_config: Json | null;
          app_source: string | null;
          github_run_id: string | null;
          callback_run_id?: string | null;
          github_run_url: string | null;
          intunewin_url: string | null;
          intunewin_size_bytes: number | null;
          unencrypted_content_size: number | null;
          encryption_info: Json | null;
          intune_app_id: string | null;
          intune_app_url: string | null;
          status: string;
          status_message: string | null;
          packager_id: string | null;
          claimed_at: string | null;
          progress_percent: number;
          error_stage: string | null;
          error_category: string | null;
          error_code: string | null;
          error_details: Json | null;
          error_message: string | null;
          created_at: string;
          updated_at: string;
          packaging_started_at: string | null;
          packaging_completed_at: string | null;
          upload_started_at: string | null;
          packager_heartbeat_at: string | null;
          completed_at: string | null;
          cancelled_at: string | null;
          cancelled_by: string | null;
          archived_at: string | null;
          is_auto_update: boolean;
          auto_update_policy_id: string | null;
          execution_profile_sha256: string | null;
          presentation_profile_sha256: string | null;
          qa_candidate_id: string | null;
          qa_requested_at: string | null;
          qa_resume_due_at: string;
          infrastructure_retry_count: number;
          infrastructure_retry_run_id: string | null;
          qa_completed_at: string | null;
        };
        Insert: {
          id?: string;
          user_id: string;
          user_email?: string | null;
          tenant_id?: string | null;
          winget_id: string;
          version: string;
          display_name: string;
          publisher?: string | null;
          architecture?: string | null;
          installer_type?: string | null;
          installer_url?: string | null;
          installer_sha256?: string | null;
          install_command?: string | null;
          uninstall_command?: string | null;
          install_scope?: string | null;
          silent_switches?: string | null;
          detection_rules?: Json | null;
          package_config?: Json | null;
          app_source?: string | null;
          github_run_id?: string | null;
          github_run_url?: string | null;
          intunewin_url?: string | null;
          intunewin_size_bytes?: number | null;
          unencrypted_content_size?: number | null;
          encryption_info?: Json | null;
          intune_app_id?: string | null;
          intune_app_url?: string | null;
          status?: string;
          status_message?: string | null;
          packager_id?: string | null;
          claimed_at?: string | null;
          progress_percent?: number;
          error_stage?: string | null;
          error_category?: string | null;
          error_code?: string | null;
          error_details?: Json | null;
          error_message?: string | null;
          created_at?: string;
          updated_at?: string;
          packaging_started_at?: string | null;
          packaging_completed_at?: string | null;
          upload_started_at?: string | null;
          packager_heartbeat_at?: string | null;
          completed_at?: string | null;
          cancelled_at?: string | null;
          cancelled_by?: string | null;
          archived_at?: string | null;
          is_auto_update?: boolean;
          auto_update_policy_id?: string | null;
          execution_profile_sha256?: string | null;
          presentation_profile_sha256?: string | null;
          qa_candidate_id?: string | null;
          qa_requested_at?: string | null;
          qa_resume_due_at?: string;
          infrastructure_retry_count?: number;
          infrastructure_retry_run_id?: string | null;
          qa_completed_at?: string | null;
        };
        Update: {
          id?: string;
          user_id?: string;
          user_email?: string | null;
          tenant_id?: string | null;
          winget_id?: string;
          version?: string;
          display_name?: string;
          publisher?: string | null;
          architecture?: string | null;
          installer_type?: string | null;
          installer_url?: string | null;
          installer_sha256?: string | null;
          install_command?: string | null;
          uninstall_command?: string | null;
          install_scope?: string | null;
          silent_switches?: string | null;
          detection_rules?: Json | null;
          package_config?: Json | null;
          app_source?: string | null;
          github_run_id?: string | null;
          callback_run_id?: string | null;
          github_run_url?: string | null;
          intunewin_url?: string | null;
          intunewin_size_bytes?: number | null;
          unencrypted_content_size?: number | null;
          encryption_info?: Json | null;
          intune_app_id?: string | null;
          intune_app_url?: string | null;
          status?: string;
          status_message?: string | null;
          packager_id?: string | null;
          claimed_at?: string | null;
          progress_percent?: number;
          error_stage?: string | null;
          error_category?: string | null;
          error_code?: string | null;
          error_details?: Json | null;
          error_message?: string | null;
          created_at?: string;
          updated_at?: string;
          packaging_started_at?: string | null;
          packaging_completed_at?: string | null;
          upload_started_at?: string | null;
          packager_heartbeat_at?: string | null;
          completed_at?: string | null;
          cancelled_at?: string | null;
          cancelled_by?: string | null;
          archived_at?: string | null;
          is_auto_update?: boolean;
          auto_update_policy_id?: string | null;
          execution_profile_sha256?: string | null;
          presentation_profile_sha256?: string | null;
          qa_candidate_id?: string | null;
          qa_requested_at?: string | null;
          qa_resume_due_at?: string;
          infrastructure_retry_count?: number;
          infrastructure_retry_run_id?: string | null;
          qa_completed_at?: string | null;
        };
        Relationships: GenericRelationship[];
      };
      upload_history: {
        Row: {
          id: string;
          packaging_job_id: string | null;
          user_id: string;
          winget_id: string;
          version: string;
          display_name: string;
          publisher: string | null;
          intune_app_id: string;
          intune_app_url: string | null;
          intune_tenant_id: string | null;
          app_source: string | null;
          deployed_at: string;
          removed_at: string | null;
        };
        Insert: {
          id?: string;
          packaging_job_id?: string | null;
          user_id: string;
          winget_id: string;
          version: string;
          display_name: string;
          publisher?: string | null;
          intune_app_id: string;
          intune_app_url?: string | null;
          intune_tenant_id?: string | null;
          app_source?: string | null;
          deployed_at?: string;
          removed_at?: string | null;
        };
        Update: {
          id?: string;
          packaging_job_id?: string | null;
          user_id?: string;
          winget_id?: string;
          version?: string;
          display_name?: string;
          publisher?: string | null;
          intune_app_id?: string;
          intune_app_url?: string | null;
          intune_tenant_id?: string | null;
          app_source?: string | null;
          deployed_at?: string;
          removed_at?: string | null;
        };
        Relationships: GenericRelationship[];
      };
      tenant_deployer_groups: {
        Row: {
          tenant_id: string;
          group_id: string;
          group_name: string;
          updated_by_user_id: string;
          updated_by_email: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          tenant_id: string;
          group_id: string;
          group_name: string;
          updated_by_user_id: string;
          updated_by_email?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          tenant_id?: string;
          group_id?: string;
          group_name?: string;
          updated_by_user_id?: string;
          updated_by_email?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Relationships: GenericRelationship[];
      };
      tenant_consent: {
        Row: {
          id: string;
          tenant_id: string;
          tenant_name: string | null;
          consented_by_user_id: string;
          consented_by_email: string | null;
          consent_granted_at: string;
          service_principal_id: string | null;
          is_active: boolean;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          tenant_id: string;
          tenant_name?: string | null;
          consented_by_user_id: string;
          consented_by_email?: string | null;
          consent_granted_at?: string;
          service_principal_id?: string | null;
          is_active?: boolean;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          tenant_id?: string;
          tenant_name?: string | null;
          consented_by_user_id?: string;
          consented_by_email?: string | null;
          consent_granted_at?: string;
          service_principal_id?: string | null;
          is_active?: boolean;
          created_at?: string;
          updated_at?: string;
        };
        Relationships: GenericRelationship[];
      };
      msp_organizations: {
        Row: {
          id: string;
          name: string;
          slug: string;
          primary_tenant_id: string;
          created_by_user_id: string;
          created_by_email: string | null;
          subscription_tier: string | null;
          is_active: boolean;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          name: string;
          slug: string;
          primary_tenant_id: string;
          created_by_user_id: string;
          created_by_email?: string | null;
          subscription_tier?: string | null;
          is_active?: boolean;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          name?: string;
          slug?: string;
          primary_tenant_id?: string;
          created_by_user_id?: string;
          created_by_email?: string | null;
          subscription_tier?: string | null;
          is_active?: boolean;
          created_at?: string;
          updated_at?: string;
        };
        Relationships: GenericRelationship[];
      };
      msp_managed_tenants: {
        Row: {
          id: string;
          msp_organization_id: string;
          tenant_id: string | null;
          tenant_name: string | null;
          display_name: string;
          consent_status: 'pending' | 'granted' | 'revoked' | 'consent_incomplete';
          consent_granted_at: string | null;
          consented_by_email: string | null;
          added_by_user_id: string;
          notes: string | null;
          is_active: boolean;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          msp_organization_id: string;
          tenant_id?: string | null;
          tenant_name?: string | null;
          display_name: string;
          consent_status?: 'pending' | 'granted' | 'revoked' | 'consent_incomplete';
          consent_granted_at?: string | null;
          consented_by_email?: string | null;
          added_by_user_id: string;
          notes?: string | null;
          is_active?: boolean;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          msp_organization_id?: string;
          tenant_id?: string | null;
          tenant_name?: string | null;
          display_name?: string;
          consent_status?: 'pending' | 'granted' | 'revoked' | 'consent_incomplete';
          consent_granted_at?: string | null;
          consented_by_email?: string | null;
          added_by_user_id?: string;
          notes?: string | null;
          is_active?: boolean;
          created_at?: string;
          updated_at?: string;
        };
        Relationships: GenericRelationship[];
      };
      msp_user_memberships: {
        Row: {
          id: string;
          msp_organization_id: string;
          user_id: string;
          user_email: string;
          user_name: string | null;
          user_tenant_id: string | null;
          role: 'owner' | 'admin' | 'operator' | 'viewer';
          access_mode: 'full' | 'customer_only';
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          msp_organization_id: string;
          user_id: string;
          user_email: string;
          user_name?: string | null;
          user_tenant_id?: string | null;
          role?: 'owner' | 'admin' | 'operator' | 'viewer';
          access_mode?: 'full' | 'customer_only';
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          msp_organization_id?: string;
          user_id?: string;
          user_email?: string;
          user_name?: string | null;
          user_tenant_id?: string | null;
          role?: 'owner' | 'admin' | 'operator' | 'viewer';
          access_mode?: 'full' | 'customer_only';
          created_at?: string;
          updated_at?: string;
        };
        Relationships: GenericRelationship[];
      };
      notification_preferences: {
        Row: {
          id: string;
          user_id: string;
          email_enabled: boolean;
          email_frequency: 'immediate' | 'daily' | 'weekly';
          email_address: string | null;
          notify_critical_only: boolean;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          user_id: string;
          email_enabled?: boolean;
          email_frequency?: 'immediate' | 'daily' | 'weekly';
          email_address?: string | null;
          notify_critical_only?: boolean;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          user_id?: string;
          email_enabled?: boolean;
          email_frequency?: 'immediate' | 'daily' | 'weekly';
          email_address?: string | null;
          notify_critical_only?: boolean;
          created_at?: string;
          updated_at?: string;
        };
        Relationships: GenericRelationship[];
      };
      webhook_configurations: {
        Row: {
          id: string;
          user_id: string;
          name: string;
          url: string;
          webhook_type: 'slack' | 'teams' | 'discord' | 'custom';
          secret: string | null;
          headers: Record<string, string>;
          is_enabled: boolean;
          failure_count: number;
          last_failure_at: string | null;
          last_success_at: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          user_id: string;
          name: string;
          url: string;
          webhook_type: 'slack' | 'teams' | 'discord' | 'custom';
          secret?: string | null;
          headers?: Record<string, string>;
          is_enabled?: boolean;
          failure_count?: number;
          last_failure_at?: string | null;
          last_success_at?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          user_id?: string;
          name?: string;
          url?: string;
          webhook_type?: 'slack' | 'teams' | 'discord' | 'custom';
          secret?: string | null;
          headers?: Record<string, string>;
          is_enabled?: boolean;
          failure_count?: number;
          last_failure_at?: string | null;
          last_success_at?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Relationships: GenericRelationship[];
      };
      notification_history: {
        Row: {
          id: string;
          user_id: string;
          channel: 'email' | 'webhook';
          webhook_id: string | null;
          payload: Record<string, unknown>;
          status: 'pending' | 'sent' | 'failed';
          error_message: string | null;
          apps_notified: number;
          created_at: string;
          sent_at: string | null;
          updated_at: string;
        };
        Insert: {
          id?: string;
          user_id: string;
          channel: 'email' | 'webhook';
          webhook_id?: string | null;
          payload: Record<string, unknown>;
          status?: 'pending' | 'sent' | 'failed';
          error_message?: string | null;
          apps_notified?: number;
          created_at?: string;
          sent_at?: string | null;
          updated_at?: string;
        };
        Update: {
          id?: string;
          user_id?: string;
          channel?: 'email' | 'webhook';
          webhook_id?: string | null;
          payload?: Record<string, unknown>;
          status?: 'pending' | 'sent' | 'failed';
          error_message?: string | null;
          apps_notified?: number;
          created_at?: string;
          sent_at?: string | null;
          updated_at?: string;
        };
        Relationships: GenericRelationship[];
      };
      update_check_results: {
        Row: {
          id: string;
          user_id: string;
          tenant_id: string;
          winget_id: string;
          intune_app_id: string;
          display_name: string;
          current_version: string;
          latest_version: string;
          is_critical: boolean;
          is_managed: boolean;
          large_icon_type: string | null;
          large_icon_value: string | null;
          notified_at: string | null;
          dismissed_at: string | null;
          detected_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          user_id: string;
          tenant_id: string;
          winget_id: string;
          intune_app_id: string;
          display_name: string;
          current_version: string;
          latest_version: string;
          is_critical?: boolean;
          is_managed?: boolean;
          large_icon_type?: string | null;
          large_icon_value?: string | null;
          notified_at?: string | null;
          dismissed_at?: string | null;
          detected_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          user_id?: string;
          tenant_id?: string;
          winget_id?: string;
          intune_app_id?: string;
          display_name?: string;
          current_version?: string;
          latest_version?: string;
          is_critical?: boolean;
          is_managed?: boolean;
          large_icon_type?: string | null;
          large_icon_value?: string | null;
          notified_at?: string | null;
          dismissed_at?: string | null;
          detected_at?: string;
          updated_at?: string;
        };
        Relationships: GenericRelationship[];
      };
      app_update_policies: {
        Row: {
          id: string;
          user_id: string;
          tenant_id: string;
          winget_id: string;
          policy_type: 'auto_update' | 'notify' | 'ignore' | 'pin_version';
          auto_update_scope: 'all' | 'minor' | 'major';
          pinned_version: string | null;
          deployment_config: Json | null;
          original_upload_history_id: string | null;
          last_auto_update_at: string | null;
          last_auto_update_version: string | null;
          is_enabled: boolean;
          consecutive_failures: number;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          user_id: string;
          tenant_id: string;
          winget_id: string;
          policy_type?: 'auto_update' | 'notify' | 'ignore' | 'pin_version';
          auto_update_scope?: 'all' | 'minor' | 'major';
          pinned_version?: string | null;
          deployment_config?: Json | null;
          original_upload_history_id?: string | null;
          last_auto_update_at?: string | null;
          last_auto_update_version?: string | null;
          is_enabled?: boolean;
          consecutive_failures?: number;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          user_id?: string;
          tenant_id?: string;
          winget_id?: string;
          policy_type?: 'auto_update' | 'notify' | 'ignore' | 'pin_version';
          auto_update_scope?: 'all' | 'minor' | 'major';
          pinned_version?: string | null;
          deployment_config?: Json | null;
          original_upload_history_id?: string | null;
          last_auto_update_at?: string | null;
          last_auto_update_version?: string | null;
          is_enabled?: boolean;
          consecutive_failures?: number;
          scheduler_backfill?: boolean;
          created_at?: string;
          updated_at?: string;
        };
        Relationships: GenericRelationship[];
      };
      auto_update_history: {
        Row: {
          id: string;
          policy_id: string;
          packaging_job_id: string | null;
          from_version: string;
          to_version: string;
          update_type: 'patch' | 'minor' | 'major';
          status: 'pending' | 'packaging' | 'deploying' | 'completed' | 'failed' | 'cancelled';
          error_message: string | null;
          triggered_at: string;
          completed_at: string | null;
        };
        Insert: {
          id?: string;
          policy_id: string;
          packaging_job_id?: string | null;
          from_version: string;
          to_version: string;
          update_type: 'patch' | 'minor' | 'major';
          status?: 'pending' | 'packaging' | 'deploying' | 'completed' | 'failed' | 'cancelled';
          error_message?: string | null;
          triggered_at?: string;
          completed_at?: string | null;
        };
        Update: {
          id?: string;
          policy_id?: string;
          packaging_job_id?: string | null;
          from_version?: string;
          to_version?: string;
          update_type?: 'patch' | 'minor' | 'major';
          status?: 'pending' | 'packaging' | 'deploying' | 'completed' | 'failed' | 'cancelled';
          error_message?: string | null;
          triggered_at?: string;
          completed_at?: string | null;
        };
        Relationships: GenericRelationship[];
      };
      claimed_apps: {
        Row: {
          id: string;
          user_id: string;
          tenant_id: string;
          discovered_app_id: string;
          discovered_app_name: string;
          winget_package_id: string;
          intune_app_id: string | null;
          device_count_at_claim: number | null;
          claimed_at: string;
          status: 'pending' | 'deploying' | 'deployed' | 'failed';
        };
        Insert: {
          id?: string;
          user_id: string;
          tenant_id: string;
          discovered_app_id: string;
          discovered_app_name: string;
          winget_package_id: string;
          intune_app_id?: string | null;
          device_count_at_claim?: number | null;
          claimed_at?: string;
          status?: 'pending' | 'deploying' | 'deployed' | 'failed';
        };
        Update: {
          id?: string;
          user_id?: string;
          tenant_id?: string;
          discovered_app_id?: string;
          discovered_app_name?: string;
          winget_package_id?: string;
          intune_app_id?: string | null;
          device_count_at_claim?: number | null;
          claimed_at?: string;
          status?: 'pending' | 'deploying' | 'deployed' | 'failed';
        };
        Relationships: GenericRelationship[];
      };
      msp_webhook_configurations: {
        Row: {
          id: string;
          organization_id: string;
          name: string;
          url: string;
          secret: string | null;
          event_types: string[];
          headers: Record<string, string>;
          is_enabled: boolean;
          failure_count: number;
          last_failure_at: string | null;
          last_success_at: string | null;
          created_at: string;
          updated_at: string;
          created_by_email: string;
        };
        Insert: {
          id?: string;
          organization_id: string;
          name: string;
          url: string;
          secret?: string | null;
          event_types?: string[];
          headers?: Record<string, string>;
          is_enabled?: boolean;
          failure_count?: number;
          last_failure_at?: string | null;
          last_success_at?: string | null;
          created_at?: string;
          updated_at?: string;
          created_by_email: string;
        };
        Update: {
          id?: string;
          organization_id?: string;
          name?: string;
          url?: string;
          secret?: string | null;
          event_types?: string[];
          headers?: Record<string, string>;
          is_enabled?: boolean;
          failure_count?: number;
          last_failure_at?: string | null;
          last_success_at?: string | null;
          created_at?: string;
          updated_at?: string;
          created_by_email?: string;
        };
        Relationships: GenericRelationship[];
      };
      msp_webhook_deliveries: {
        Row: {
          id: string;
          webhook_id: string;
          event_type: string;
          payload: Record<string, unknown>;
          status: 'pending' | 'success' | 'failed';
          attempts: number;
          max_attempts: number;
          response_status: number | null;
          response_body: string | null;
          error_message: string | null;
          created_at: string;
          delivered_at: string | null;
          next_retry_at: string | null;
        };
        Insert: {
          id?: string;
          webhook_id: string;
          event_type: string;
          payload: Record<string, unknown>;
          status?: 'pending' | 'success' | 'failed';
          attempts?: number;
          max_attempts?: number;
          response_status?: number | null;
          response_body?: string | null;
          error_message?: string | null;
          created_at?: string;
          delivered_at?: string | null;
          next_retry_at?: string | null;
        };
        Update: {
          id?: string;
          webhook_id?: string;
          event_type?: string;
          payload?: Record<string, unknown>;
          status?: 'pending' | 'success' | 'failed';
          attempts?: number;
          max_attempts?: number;
          response_status?: number | null;
          response_body?: string | null;
          error_message?: string | null;
          created_at?: string;
          delivered_at?: string | null;
          next_retry_at?: string | null;
        };
        Relationships: GenericRelationship[];
      };
      msp_batch_deployments: {
        Row: {
          id: string;
          organization_id: string;
          created_by_user_id: string;
          created_by_email: string | null;
          winget_id: string;
          display_name: string;
          version: string;
          architecture: 'x64' | 'x86' | 'arm64' | 'arm' | 'neutral';
          total_tenants: number;
          completed_tenants: number;
          failed_tenants: number;
          concurrency_limit: number;
          status: 'pending' | 'in_progress' | 'completed' | 'cancelled' | 'failed';
          started_at: string | null;
          completed_at: string | null;
          cancelled_at: string | null;
          cancelled_by_email: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          organization_id: string;
          created_by_user_id: string;
          created_by_email?: string | null;
          winget_id: string;
          display_name: string;
          version: string;
          architecture?: 'x64' | 'x86' | 'arm64' | 'arm' | 'neutral';
          total_tenants: number;
          completed_tenants?: number;
          failed_tenants?: number;
          concurrency_limit?: number;
          status?: 'pending' | 'in_progress' | 'completed' | 'cancelled' | 'failed';
          started_at?: string | null;
          completed_at?: string | null;
          cancelled_at?: string | null;
          cancelled_by_email?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          organization_id?: string;
          created_by_user_id?: string;
          created_by_email?: string | null;
          winget_id?: string;
          display_name?: string;
          version?: string;
          architecture?: 'x64' | 'x86' | 'arm64' | 'arm' | 'neutral';
          total_tenants?: number;
          completed_tenants?: number;
          failed_tenants?: number;
          concurrency_limit?: number;
          status?: 'pending' | 'in_progress' | 'completed' | 'cancelled' | 'failed';
          started_at?: string | null;
          completed_at?: string | null;
          cancelled_at?: string | null;
          cancelled_by_email?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Relationships: GenericRelationship[];
      };
      msp_batch_deployment_items: {
        Row: {
          id: string;
          batch_id: string;
          tenant_id: string;
          tenant_display_name: string;
          packaging_job_id: string | null;
          status: 'pending' | 'in_progress' | 'completed' | 'failed' | 'skipped';
          error_message: string | null;
          started_at: string | null;
          completed_at: string | null;
        };
        Insert: {
          id?: string;
          batch_id: string;
          tenant_id: string;
          tenant_display_name: string;
          packaging_job_id?: string | null;
          status?: 'pending' | 'in_progress' | 'completed' | 'failed' | 'skipped';
          error_message?: string | null;
          started_at?: string | null;
          completed_at?: string | null;
        };
        Update: {
          id?: string;
          batch_id?: string;
          tenant_id?: string;
          tenant_display_name?: string;
          packaging_job_id?: string | null;
          status?: 'pending' | 'in_progress' | 'completed' | 'failed' | 'skipped';
          error_message?: string | null;
          started_at?: string | null;
          completed_at?: string | null;
        };
        Relationships: GenericRelationship[];
      };
      curated_apps: {
        Row: {
          id: number;
          winget_id: string;
          chocolatey_id: string | null;
          name: string;
          publisher: string;
          latest_version: string | null;
          description: string | null;
          homepage: string | null;
          license: string | null;
          chocolatey_downloads: number | null;
          popularity_rank: number | null;
          category: string | null;
          subcategory: string | null;
          tags: string[];
          icon_path: string | null;
          has_icon: boolean;
          curation_notes: string | null;
          manually_mapped: boolean;
          is_verified: boolean;
          is_winget_verified: boolean | null;
          is_locale_variant: boolean | null;
          app_source: string | null;
          upstream_miss_count: number;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: number;
          winget_id: string;
          chocolatey_id?: string | null;
          name: string;
          publisher: string;
          latest_version?: string | null;
          description?: string | null;
          homepage?: string | null;
          license?: string | null;
          chocolatey_downloads?: number | null;
          popularity_rank?: number | null;
          category?: string | null;
          subcategory?: string | null;
          tags?: string[];
          icon_path?: string | null;
          has_icon?: boolean;
          curation_notes?: string | null;
          manually_mapped?: boolean;
          is_verified?: boolean;
          is_winget_verified?: boolean | null;
          is_locale_variant?: boolean | null;
          app_source?: string | null;
          upstream_miss_count?: number;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: number;
          winget_id?: string;
          chocolatey_id?: string | null;
          name?: string;
          publisher?: string;
          latest_version?: string | null;
          description?: string | null;
          homepage?: string | null;
          license?: string | null;
          chocolatey_downloads?: number | null;
          popularity_rank?: number | null;
          category?: string | null;
          subcategory?: string | null;
          tags?: string[];
          icon_path?: string | null;
          has_icon?: boolean;
          curation_notes?: string | null;
          manually_mapped?: boolean;
          is_verified?: boolean;
          is_winget_verified?: boolean | null;
          is_locale_variant?: boolean | null;
          app_source?: string | null;
          upstream_miss_count?: number;
          created_at?: string;
          updated_at?: string;
        };
        Relationships: GenericRelationship[];
      };
      app_ratings: {
        Row: {
          id: string;
          app_id: string;
          user_id: string;
          user_email: string | null;
          rating: number;
          comment: string | null;
          deployment_success: boolean | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          app_id: string;
          user_id: string;
          user_email?: string | null;
          rating: number;
          comment?: string | null;
          deployment_success?: boolean | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          app_id?: string;
          user_id?: string;
          user_email?: string | null;
          rating?: number;
          comment?: string | null;
          deployment_success?: boolean | null;
          created_at?: string;
          updated_at?: string;
        };
        Relationships: GenericRelationship[];
      };
      detection_rule_feedback: {
        Row: {
          id: string;
          app_id: string;
          user_id: string;
          user_email: string | null;
          feedback_type: 'working' | 'not_working' | 'partial' | 'suggestion';
          description: string | null;
          environment_info: Json | null;
          status: 'pending' | 'reviewed' | 'implemented' | 'rejected';
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          app_id: string;
          user_id: string;
          user_email?: string | null;
          feedback_type: 'working' | 'not_working' | 'partial' | 'suggestion';
          description?: string | null;
          environment_info?: Json | null;
          status?: 'pending' | 'reviewed' | 'implemented' | 'rejected';
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          app_id?: string;
          user_id?: string;
          user_email?: string | null;
          feedback_type?: 'working' | 'not_working' | 'partial' | 'suggestion';
          description?: string | null;
          environment_info?: Json | null;
          status?: 'pending' | 'reviewed' | 'implemented' | 'rejected';
          created_at?: string;
          updated_at?: string;
        };
        Relationships: GenericRelationship[];
      };
      app_suggestions: {
        Row: {
          id: string;
          winget_id: string;
          suggested_by_user_id: string;
          suggested_by_email: string | null;
          reason: string | null;
          votes_count: number;
          status: 'pending' | 'approved' | 'rejected' | 'implemented';
          github_issue_number: number | null;
          github_issue_url: string | null;
          reviewed_at: string | null;
          reviewed_by: string | null;
          created_at: string;
        };
        Insert: {
          id?: string;
          winget_id: string;
          suggested_by_user_id: string;
          suggested_by_email?: string | null;
          reason?: string | null;
          votes_count?: number;
          status?: 'pending' | 'approved' | 'rejected' | 'implemented';
          github_issue_number?: number | null;
          github_issue_url?: string | null;
          reviewed_at?: string | null;
          reviewed_by?: string | null;
          created_at?: string;
        };
        Update: {
          id?: string;
          winget_id?: string;
          suggested_by_user_id?: string;
          suggested_by_email?: string | null;
          reason?: string | null;
          votes_count?: number;
          status?: 'pending' | 'approved' | 'rejected' | 'implemented';
          github_issue_number?: number | null;
          github_issue_url?: string | null;
          reviewed_at?: string | null;
          reviewed_by?: string | null;
          created_at?: string;
        };
        Relationships: GenericRelationship[];
      };
      app_suggestion_votes: {
        Row: {
          id: string;
          suggestion_id: string;
          user_id: string;
          user_email: string | null;
          created_at: string;
        };
        Insert: {
          id?: string;
          suggestion_id: string;
          user_id: string;
          user_email?: string | null;
          created_at?: string;
        };
        Update: {
          id?: string;
          suggestion_id?: string;
          user_id?: string;
          user_email?: string | null;
          created_at?: string;
        };
        Relationships: GenericRelationship[];
      };
      discovered_apps_cache: {
        Row: {
          id: string;
          user_id: string;
          tenant_id: string;
          discovered_app_id: string;
          display_name: string;
          version: string | null;
          publisher: string | null;
          device_count: number;
          platform: string;
          matched_package_id: string | null;
          match_confidence: number | null;
          match_status: string;
          app_data: Json;
          last_synced: string;
        };
        Insert: {
          id?: string;
          user_id: string;
          tenant_id: string;
          discovered_app_id: string;
          display_name: string;
          version?: string | null;
          publisher?: string | null;
          device_count: number;
          platform: string;
          matched_package_id?: string | null;
          match_confidence?: number | null;
          match_status: string;
          app_data: Json;
          last_synced?: string;
        };
        Update: {
          id?: string;
          user_id?: string;
          tenant_id?: string;
          discovered_app_id?: string;
          display_name?: string;
          version?: string | null;
          publisher?: string | null;
          device_count?: number;
          platform?: string;
          matched_package_id?: string | null;
          match_confidence?: number | null;
          match_status?: string;
          app_data?: Json;
          last_synced?: string;
        };
        Relationships: GenericRelationship[];
      };
      manual_app_mappings: {
        Row: {
          id: string;
          discovered_app_name: string;
          discovered_publisher: string | null;
          winget_package_id: string;
          tenant_id: string | null;
          created_by: string | null;
          is_verified: boolean;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          discovered_app_name: string;
          discovered_publisher?: string | null;
          winget_package_id: string;
          tenant_id?: string | null;
          created_by?: string | null;
          is_verified?: boolean;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          discovered_app_name?: string;
          discovered_publisher?: string | null;
          winget_package_id?: string;
          tenant_id?: string | null;
          created_by?: string | null;
          is_verified?: boolean;
          created_at?: string;
          updated_at?: string;
        };
        Relationships: GenericRelationship[];
      };
      msp_invitations: {
        Row: {
          id: string;
          organization_id: string;
          email: string;
          role: 'owner' | 'admin' | 'operator' | 'viewer';
          access_mode: 'full' | 'customer_only';
          invited_by_user_id: string;
          invited_by_email: string | null;
          token: string;
          expires_at: string;
          accepted_at: string | null;
          created_at: string;
        };
        Insert: {
          id?: string;
          organization_id: string;
          email: string;
          role: 'owner' | 'admin' | 'operator' | 'viewer';
          access_mode?: 'full' | 'customer_only';
          invited_by_user_id: string;
          invited_by_email?: string | null;
          token: string;
          expires_at: string;
          accepted_at?: string | null;
          created_at?: string;
        };
        Update: {
          id?: string;
          organization_id?: string;
          email?: string;
          role?: 'owner' | 'admin' | 'operator' | 'viewer';
          access_mode?: 'full' | 'customer_only';
          invited_by_user_id?: string;
          invited_by_email?: string | null;
          token?: string;
          expires_at?: string;
          accepted_at?: string | null;
          created_at?: string;
        };
        Relationships: GenericRelationship[];
      };
      user_notifications: {
        Row: {
          id: string;
          user_id: string;
          user_email: string;
          type: string;
          title: string;
          message: string | null;
          data: Record<string, unknown> | null;
          read_at: string | null;
          created_at: string;
        };
        Insert: {
          id?: string;
          user_id: string;
          user_email: string;
          type: string;
          title: string;
          message?: string | null;
          data?: Record<string, unknown> | null;
          read_at?: string | null;
          created_at?: string;
        };
        Update: {
          id?: string;
          user_id?: string;
          user_email?: string;
          type?: string;
          title?: string;
          message?: string | null;
          data?: Record<string, unknown> | null;
          read_at?: string | null;
          created_at?: string;
        };
        Relationships: GenericRelationship[];
      };
      sccm_migrations: {
        Row: {
          id: string;
          user_id: string;
          tenant_id: string;
          name: string;
          description: string | null;
          source_type: string;
          source_site_code: string | null;
          source_site_name: string | null;
          imported_file_name: string | null;
          total_apps: number;
          matched_apps: number;
          partial_match_apps: number;
          unmatched_apps: number;
          excluded_apps: number;
          migrated_apps: number;
          failed_apps: number;
          status: string;
          error_message: string | null;
          created_at: string;
          updated_at: string;
          last_migration_at: string | null;
        };
        Insert: {
          id?: string;
          user_id: string;
          tenant_id: string;
          name: string;
          description?: string | null;
          source_type: string;
          source_site_code?: string | null;
          source_site_name?: string | null;
          imported_file_name?: string | null;
          total_apps?: number;
          matched_apps?: number;
          partial_match_apps?: number;
          unmatched_apps?: number;
          excluded_apps?: number;
          migrated_apps?: number;
          failed_apps?: number;
          status?: string;
          error_message?: string | null;
          created_at?: string;
          updated_at?: string;
          last_migration_at?: string | null;
        };
        Update: {
          id?: string;
          user_id?: string;
          tenant_id?: string;
          name?: string;
          description?: string | null;
          source_type?: string;
          source_site_code?: string | null;
          source_site_name?: string | null;
          imported_file_name?: string | null;
          total_apps?: number;
          matched_apps?: number;
          partial_match_apps?: number;
          unmatched_apps?: number;
          excluded_apps?: number;
          migrated_apps?: number;
          failed_apps?: number;
          status?: string;
          error_message?: string | null;
          created_at?: string;
          updated_at?: string;
          last_migration_at?: string | null;
        };
        Relationships: GenericRelationship[];
      };
      sccm_apps: {
        Row: {
          id: string;
          migration_id: string;
          user_id: string;
          tenant_id: string;
          sccm_ci_id: string;
          display_name: string;
          manufacturer: string | null;
          version: string | null;
          technology: string;
          is_deployed: boolean;
          deployment_count: number;
          sccm_app_data: Json;
          sccm_detection_rules: Json | null;
          sccm_install_command: string | null;
          sccm_uninstall_command: string | null;
          sccm_install_behavior: string | null;
          sccm_admin_categories: string[] | null;
          match_status: string;
          match_confidence: number | null;
          matched_winget_id: string | null;
          matched_winget_name: string | null;
          partial_matches: Json | null;
          matched_by: string | null;
          preserve_detection_rules: boolean;
          preserve_install_commands: boolean;
          use_winget_defaults: boolean;
          custom_settings: Json | null;
          converted_detection_rules: Json | null;
          converted_install_behavior: string | null;
          migration_status: string;
          migration_error: string | null;
          intune_app_id: string | null;
          migrated_at: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          migration_id: string;
          user_id: string;
          tenant_id: string;
          sccm_ci_id: string;
          display_name: string;
          manufacturer?: string | null;
          version?: string | null;
          technology: string;
          is_deployed?: boolean;
          deployment_count?: number;
          sccm_app_data: Json;
          sccm_detection_rules?: Json | null;
          sccm_install_command?: string | null;
          sccm_uninstall_command?: string | null;
          sccm_install_behavior?: string | null;
          sccm_admin_categories?: string[] | null;
          match_status?: string;
          match_confidence?: number | null;
          matched_winget_id?: string | null;
          matched_winget_name?: string | null;
          partial_matches?: Json | null;
          matched_by?: string | null;
          preserve_detection_rules?: boolean;
          preserve_install_commands?: boolean;
          use_winget_defaults?: boolean;
          custom_settings?: Json | null;
          converted_detection_rules?: Json | null;
          converted_install_behavior?: string | null;
          migration_status?: string;
          migration_error?: string | null;
          intune_app_id?: string | null;
          migrated_at?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          migration_id?: string;
          user_id?: string;
          tenant_id?: string;
          sccm_ci_id?: string;
          display_name?: string;
          manufacturer?: string | null;
          version?: string | null;
          technology?: string;
          is_deployed?: boolean;
          deployment_count?: number;
          sccm_app_data?: Json;
          sccm_detection_rules?: Json | null;
          sccm_install_command?: string | null;
          sccm_uninstall_command?: string | null;
          sccm_install_behavior?: string | null;
          sccm_admin_categories?: string[] | null;
          match_status?: string;
          match_confidence?: number | null;
          matched_winget_id?: string | null;
          matched_winget_name?: string | null;
          partial_matches?: Json | null;
          matched_by?: string | null;
          preserve_detection_rules?: boolean;
          preserve_install_commands?: boolean;
          use_winget_defaults?: boolean;
          custom_settings?: Json | null;
          converted_detection_rules?: Json | null;
          converted_install_behavior?: string | null;
          migration_status?: string;
          migration_error?: string | null;
          intune_app_id?: string | null;
          migrated_at?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Relationships: GenericRelationship[];
      };
      version_history: {
        Row: {
          id: string;
          winget_id: string;
          version: string;
          installer_url: string | null;
          installer_sha256: string | null;
          installer_type: string | null;
          installer_scope: string | null;
          installers: Json | null;
          release_date: string | null;
          created_at: string;
        };
        Insert: {
          id?: string;
          winget_id: string;
          version: string;
          installer_url?: string | null;
          installer_sha256?: string | null;
          installer_type?: string | null;
          installer_scope?: string | null;
          installers?: Json | null;
          release_date?: string | null;
          created_at?: string;
        };
        Update: {
          id?: string;
          winget_id?: string;
          version?: string;
          installer_url?: string | null;
          installer_sha256?: string | null;
          installer_type?: string | null;
          installer_scope?: string | null;
          installers?: Json | null;
          release_date?: string | null;
          created_at?: string;
        };
        Relationships: GenericRelationship[];
      };
      msp_audit_logs: {
        Row: {
          id: string;
          organization_id: string;
          user_id: string;
          user_email: string;
          action: string;
          resource_type: string | null;
          resource_id: string | null;
          details: Record<string, unknown> | null;
          ip_address: string | null;
          user_agent: string | null;
          created_at: string;
        };
        Insert: {
          id?: string;
          organization_id: string;
          user_id: string;
          user_email: string;
          action: string;
          resource_type?: string | null;
          resource_id?: string | null;
          details?: Record<string, unknown> | null;
          ip_address?: string | null;
          user_agent?: string | null;
          created_at?: string;
        };
        Update: {
          id?: string;
          organization_id?: string;
          user_id?: string;
          user_email?: string;
          action?: string;
          resource_type?: string | null;
          resource_id?: string | null;
          details?: Record<string, unknown> | null;
          ip_address?: string | null;
          user_agent?: string | null;
          created_at?: string;
        };
        Relationships: GenericRelationship[];
      };
      usage_metrics: {
        Row: {
          id: string;
          organization_id: string;
          tenant_id: string | null;
          metric_type: string;
          count: number;
          period_start: string;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: string;
          organization_id: string;
          tenant_id?: string | null;
          metric_type: string;
          count?: number;
          period_start: string;
          created_at?: string;
          updated_at?: string;
        };
        Update: {
          id?: string;
          organization_id?: string;
          tenant_id?: string | null;
          metric_type?: string;
          count?: number;
          period_start?: string;
          created_at?: string;
          updated_at?: string;
        };
        Relationships: GenericRelationship[];
      };
      sccm_migration_history: {
        Row: {
          id: string;
          migration_id: string;
          user_id: string;
          tenant_id: string;
          action: string;
          app_id: string | null;
          app_name: string | null;
          previous_value: Record<string, unknown> | null;
          new_value: Record<string, unknown> | null;
          success: boolean;
          error_message: string | null;
          affected_count: number | null;
          created_at: string;
        };
        Insert: {
          id?: string;
          migration_id: string;
          user_id: string;
          tenant_id: string;
          action: string;
          app_id?: string | null;
          app_name?: string | null;
          previous_value?: Record<string, unknown> | null;
          new_value?: Record<string, unknown> | null;
          success: boolean;
          error_message?: string | null;
          affected_count?: number | null;
          created_at?: string;
        };
        Update: {
          id?: string;
          migration_id?: string;
          user_id?: string;
          tenant_id?: string;
          action?: string;
          app_id?: string | null;
          app_name?: string | null;
          previous_value?: Record<string, unknown> | null;
          new_value?: Record<string, unknown> | null;
          success?: boolean;
          error_message?: string | null;
          affected_count?: number | null;
          created_at?: string;
        };
        Relationships: GenericRelationship[];
      };
    };
    Views: {
      msp_organization_stats: {
        Row: {
          organization_id: string;
          organization_name: string;
          slug: string;
          is_active: boolean;
          total_tenants: number;
          active_tenants: number;
          pending_tenants: number;
          total_members: number;
          total_jobs: number;
          completed_jobs: number;
          created_at: string;
          updated_at: string;
        };
        Relationships: GenericRelationship[];
      };
      notification_stats: {
        Row: {
          user_id: string;
          email_enabled: boolean;
          email_frequency: 'immediate' | 'daily' | 'weekly';
          notify_critical_only: boolean;
          active_webhooks: number;
          pending_updates: number;
          pending_critical_updates: number;
          notifications_sent_30d: number;
          created_at: string;
          updated_at: string;
        };
        Relationships: GenericRelationship[];
      };
      update_policy_stats: {
        Row: {
          user_id: string;
          tenant_id: string;
          total_policies: number;
          auto_update_enabled: number;
          notify_only: number;
          ignored: number;
          pinned: number;
          successful_updates_30d: number;
          failed_updates_30d: number;
        };
        Relationships: GenericRelationship[];
      };
    };
    Functions: {
      qa_curated_before: { Args: { p_ordinary_id: string | null }; Returns: Json };
      next_qa_curated_security_eligible: { Args: Record<string, never>; Returns: Json };
      qa_installer_security_waiting_errors: { Args: Record<string, never>; Returns: Json };
      qa_installer_security_recheck_schedule: { Args: { p_sha256: string[] }; Returns: Array<{ sha256: string; demand: boolean; eligible_at: string; malicious: number }> };
      qa_curated_installer_security_held: { Args: { p_inputs: Json }; Returns: boolean };
      refresh_qa_installer_security_holds: { Args: Record<string, never>; Returns: number };
      record_qa_installer_security_refusal: { Args: { p_candidate_id: string; p_run_id: string; p_sha256: string; p_malicious: number; p_observed_at: string }; Returns: undefined };
      claim_qa_installer_security_rechecks: { Args: { p_secret: string; p_candidate_id: string; p_limit: number }; Returns: Json };
      complete_qa_installer_security_recheck: { Args: { p_secret: string; p_sha256: string; p_lease: string; p_malicious: number; p_suspicious: number; p_total_engines: number; p_analyzed_at: string }; Returns: boolean };
      begin_qa_live_curated_session: {
        Args: { p_app_id: string; p_version: string; p_architecture: string; p_upgrade_planned: boolean; p_host_custom_config: boolean; p_run_id: number | string; p_run_attempt: number };
        Returns: Json;
      };
      publish_qa_live_curated_phase: {
        Args: { p_session_id: string; p_run_id: number | string; p_run_attempt: number; p_phase: string; p_observed_at: string };
        Returns: boolean;
      };
      authorize_qa_live_curated_frame: {
        Args: { p_session_id: string; p_run_id: number | string; p_run_attempt: number; p_captured_at: string };
        Returns: boolean;
      };
      publish_qa_live_curated_frame_metadata: {
        Args: { p_session_id: string; p_run_id: number | string; p_run_attempt: number; p_object_path: string; p_sequence: number; p_captured_at: string; p_width: number; p_height: number; p_byte_size: number };
        Returns: boolean;
      };
      end_qa_live_curated_session: {
        Args: { p_session_id: string; p_run_id: number | string; p_run_attempt: number };
        Returns: Json;
      };
      insert_qa_candidate_if_absent: {
        Args: { p_candidate: Json };
        Returns: Json;
      };
      qa_queue_run_hints: {
        Args: { p_ids?: string[] };
        Returns: Array<{ id: string; winget_id: string; version: string; priority: number; enqueued_at: string; deferred_since: string | null; blocked: boolean; seconds: number | null; jobs: number }>;
      };
      claim_qa_work: {
        Args: { p_kind: 'ordinary' | 'curated'; p_id: string; p_packager_commit: string };
        Returns: Json;
      };
      release_curated_infrastructure_hold: {
        Args: { p_key: string; p_expected_updated_at: string; p_run_id: string; p_attempt: number; p_evidence: string };
        Returns: undefined;
      };
      qa_retest_grant_eligible: {
        Args: { p_candidate_id: string };
        Returns: boolean;
      };
      qa_toolchain_backfill_page: {
        Args: { p_after?: string; p_limit?: number; p_terminal_retry_ids?: string[] };
        Returns: Json;
      };
      record_qa_source_failure: {
        Args: { p_source_key: string; p_candidate_id: string; p_attempt: number };
        Returns: string;
      };
      qa_vt_candidate_lookup_retry_at: {
        Args: { p_sha256: string };
        Returns: string | null;
      };
      authorize_qa_live_frame_ingest: {
        Args: {
          p_secret: string;
          p_candidate_id: string;
          p_captured_at: string;
        };
        Returns: boolean;
      };
      authorize_qa_live_frame_cleanup: {
        Args: {
          p_secret: string;
          p_candidate_id: string;
        };
        Returns: boolean;
      };
      publish_qa_live_frame_metadata: {
        Args: {
          p_secret: string;
          p_candidate_id: string;
          p_object_path: string;
          p_sequence: number;
          p_captured_at: string;
          p_width: number;
          p_height: number;
          p_byte_size: number;
        };
        Returns: boolean;
      };
      qa_missing_demand_backfill_ids: {
        Args: {
          p_limit?: number;
        };
        Returns: Array<{
          winget_id: string;
        }>;
      };
      qa_cron_demand_backfill_ids: {
        Args: {
          p_limit?: number;
        };
        Returns: Array<{
          winget_id: string;
        }>;
      };
      qa_idle_catalog_backfill_ids: {
        Args: {
          p_limit?: number;
        };
        Returns: Array<{
          winget_id: string;
        }>;
      };
      record_qa_demand_backfill_selection: {
        Args: {
          p_winget_ids: string[];
        };
        Returns: void;
      };
      increment_usage: {
        Args: {
          p_org_id: string;
          p_tenant_id: string | null;
          p_metric_type: string;
        };
        Returns: void;
      };
      check_rate_limit: {
        Args: {
          p_key: string;
          p_window_ms: number;
          p_limit: number;
        };
        Returns: {
          limited: boolean;
          remaining: number;
          reset_at: number;
        };
      };
    };
    Enums: {
      [_ in never]: never;
    };
    CompositeTypes: {
      [_ in never]: never;
    };
  };
}
