-- Increase the total private launch capacity while preserving existing grants.
-- The named cohort and invitation share the same 50-account total.
CREATE OR REPLACE FUNCTION platform.trial_invitation_policy(source_id uuid) RETURNS uuid
LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE a platform.audit_logs; p platform.audit_logs; capacity numeric; expiry timestamptz;
BEGIN
 SELECT * INTO a FROM platform.audit_logs WHERE id=source_id;
 IF a.id IS NULL OR a.event_type IS DISTINCT FROM 'platform.trial-invitation-created.v1'
 OR a.category IS DISTINCT FROM 'security' OR a.actor_type IS DISTINCT FROM 'system'
 OR a.actor_user_id IS NOT NULL OR a.actor_admin_id IS NOT NULL
 OR a.subject_type IS DISTINCT FROM 'launch_policy' OR a.result_code IS DISTINCT FROM 'ready'
 OR a.metadata_schema_version IS DISTINCT FROM 1 OR a.command_id IS DISTINCT FROM a.id
 OR a.request_id IS DISTINCT FROM a.id OR (SELECT count(*) FROM jsonb_object_keys(a.metadata))<>4
 OR NOT (a.metadata ?& ARRAY['policyId','tokenHash','capacity','expiresAt'])
 OR jsonb_typeof(a.metadata->'policyId') IS DISTINCT FROM 'string'
 OR (a.metadata->>'policyId') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
 OR jsonb_typeof(a.metadata->'tokenHash') IS DISTINCT FROM 'string'
 OR (a.metadata->>'tokenHash') !~ '^[a-f0-9]{64}$'
 OR jsonb_typeof(a.metadata->'capacity') IS DISTINCT FROM 'number'
 OR jsonb_typeof(a.metadata->'expiresAt') IS DISTINCT FROM 'string'
 OR a.occurred_at IS NULL OR NOT isfinite(a.occurred_at) THEN RETURN NULL; END IF;
 SELECT * INTO p FROM platform.audit_logs WHERE id=(a.metadata->>'policyId')::uuid;
 IF platform.launch_policy_version(p.id) IS NULL OR p.result_code IS DISTINCT FROM 'cohort'
 OR p.metadata->>'environment' IS DISTINCT FROM 'staging' OR a.subject_id IS DISTINCT FROM p.id
 OR a.occurred_at<p.occurred_at THEN RETURN NULL; END IF;
 capacity:=(a.metadata->>'capacity')::numeric; expiry:=(a.metadata->>'expiresAt')::timestamptz;
 IF capacity<>trunc(capacity) OR capacity<1 OR capacity+(p.metadata->>'cohortSize')::integer>50
 OR NOT isfinite(expiry) OR expiry<=a.occurred_at OR expiry>(p.metadata->>'expiresAt')::timestamptz
 OR to_char(expiry AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')<>a.metadata->>'expiresAt'
 THEN RETURN NULL; END IF;
 RETURN p.id;
EXCEPTION WHEN OTHERS THEN RETURN NULL;
END $$;
