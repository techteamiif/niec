DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_type
    WHERE typnamespace = 'public'::regnamespace
      AND typname = 'account_status'
  ) THEN
    CREATE TYPE public.account_status AS ENUM (
      'active',
      'suspended',
      'deactivated',
      'banned',
      'deleted'
    );
  END IF;
END;
$$;

ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS account_status public.account_status NOT NULL DEFAULT 'active',
  ADD COLUMN IF NOT EXISTS account_status_reason text,
  ADD COLUMN IF NOT EXISTS account_status_updated_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS account_status_updated_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS account_deleted_at timestamptz;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'profiles_banned_reason_required'
  ) THEN
    ALTER TABLE public.profiles
      ADD CONSTRAINT profiles_banned_reason_required
      CHECK (
        account_status <> 'banned'
        OR NULLIF(BTRIM(account_status_reason), '') IS NOT NULL
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'profiles_deleted_at_matches_status'
  ) THEN
    ALTER TABLE public.profiles
      ADD CONSTRAINT profiles_deleted_at_matches_status
      CHECK ((account_status = 'deleted') = (account_deleted_at IS NOT NULL));
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.account_is_active(_user_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.profiles
    WHERE id = _user_id
      AND account_status = 'active'
  );
$$;

REVOKE ALL ON FUNCTION public.account_is_active(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.account_is_active(uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.current_account_is_active()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT public.account_is_active(auth.uid());
$$;

REVOKE ALL ON FUNCTION public.current_account_is_active() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.current_account_is_active() TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.is_staff(_user_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT public.account_is_active(_user_id)
    AND EXISTS (
      SELECT 1
      FROM public.user_roles
      WHERE user_id = _user_id
        AND role IN ('admin', 'super_admin')
    );
$$;

CREATE OR REPLACE FUNCTION public.is_active_member(_user_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT public.account_is_active(_user_id)
    AND EXISTS (
      SELECT 1
      FROM public.profiles
      WHERE id = _user_id
        AND membership_status = 'active'
    );
$$;

CREATE OR REPLACE FUNCTION public.prevent_account_lifecycle_field_updates()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF current_user NOT IN ('service_role', 'postgres', 'supabase_admin')
     AND (
       NEW.account_status IS DISTINCT FROM OLD.account_status
       OR NEW.account_status_reason IS DISTINCT FROM OLD.account_status_reason
       OR NEW.account_status_updated_at IS DISTINCT FROM OLD.account_status_updated_at
       OR NEW.account_status_updated_by IS DISTINCT FROM OLD.account_status_updated_by
       OR NEW.account_deleted_at IS DISTINCT FROM OLD.account_deleted_at
     ) THEN
    RAISE EXCEPTION 'account lifecycle fields can only be changed by trusted server operations'
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER profiles_prevent_account_lifecycle_field_updates
BEFORE UPDATE OF
  account_status,
  account_status_reason,
  account_status_updated_at,
  account_status_updated_by,
  account_deleted_at
ON public.profiles
FOR EACH ROW
EXECUTE FUNCTION public.prevent_account_lifecycle_field_updates();

CREATE OR REPLACE FUNCTION public.admin_set_account_lifecycle(
  _actor_id uuid,
  _target_id uuid,
  _status public.account_status,
  _reason text DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  _old_status public.account_status;
  _reason_text text := NULLIF(BTRIM(_reason), '');
  _is_target_staff boolean;
BEGIN
  PERFORM pg_advisory_xact_lock(746291, 1);

  IF NOT public.is_staff(_actor_id) THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;

  IF _actor_id = _target_id THEN
    RAISE EXCEPTION 'You cannot change your own account lifecycle status.';
  END IF;

  IF _status = 'banned' AND _reason_text IS NULL THEN
    RAISE EXCEPTION 'A reason is required to ban an account.';
  END IF;

  SELECT account_status
  INTO _old_status
  FROM public.profiles
  WHERE id = _target_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Account not found.';
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM public.user_roles
    WHERE user_id = _target_id
      AND role IN ('admin', 'super_admin')
  )
  INTO _is_target_staff;

  IF _is_target_staff AND NOT public.has_role(_actor_id, 'super_admin') THEN
    RAISE EXCEPTION 'Only a super admin can change a staff account.';
  END IF;

  IF _status <> 'active'
     AND public.has_role(_target_id, 'super_admin')
     AND NOT EXISTS (
       SELECT 1
       FROM public.user_roles ur
       JOIN public.profiles p ON p.id = ur.user_id
       WHERE ur.role = 'super_admin'
         AND p.account_status = 'active'
         AND p.id <> _target_id
     ) THEN
    RAISE EXCEPTION 'The last active super admin cannot be restricted.';
  END IF;

  IF _old_status = _status THEN
    RETURN;
  END IF;

  UPDATE public.profiles
  SET account_status = _status,
      account_status_reason = CASE
        WHEN _status = 'active' THEN NULL
        ELSE _reason_text
      END,
      account_status_updated_at = now(),
      account_status_updated_by = _actor_id,
      account_deleted_at = CASE
        WHEN _status = 'deleted' THEN COALESCE(account_deleted_at, now())
        ELSE NULL
      END
  WHERE id = _target_id;

  INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, metadata)
  VALUES (
    _actor_id,
    CASE _status
      WHEN 'active' THEN CASE
        WHEN _old_status = 'deleted' THEN 'account.restore'
        ELSE 'account.reinstate'
      END
      WHEN 'suspended' THEN 'account.suspend'
      WHEN 'deactivated' THEN 'account.deactivate'
      WHEN 'banned' THEN 'account.ban'
      WHEN 'deleted' THEN 'account.soft_delete'
    END,
    'profile',
    _target_id,
    jsonb_build_object(
      'from', _old_status,
      'to', _status,
      'reason', _reason_text
    )
  );
END;
$$;

REVOKE ALL ON FUNCTION public.admin_set_account_lifecycle(
  uuid,
  uuid,
  public.account_status,
  text
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_set_account_lifecycle(
  uuid,
  uuid,
  public.account_status,
  text
) TO service_role;

DO $$
DECLARE
  _table record;
  _read_policy text;
BEGIN
  FOR _table IN
    SELECT c.relname
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind IN ('r', 'p')
      AND c.relrowsecurity
  LOOP
    IF _table.relname = 'profiles' THEN
      _read_policy := '(public.current_account_is_active() AND (account_status = ''active'' OR public.is_staff(auth.uid()))) OR id = auth.uid()';
    ELSE
      _read_policy := 'public.current_account_is_active()';
    END IF;

    EXECUTE format('DROP POLICY IF EXISTS account_lifecycle_select ON public.%I', _table.relname);
    EXECUTE format(
      'CREATE POLICY account_lifecycle_select ON public.%I AS RESTRICTIVE FOR SELECT TO authenticated USING (%s)',
      _table.relname,
      _read_policy
    );

    EXECUTE format('DROP POLICY IF EXISTS account_lifecycle_insert ON public.%I', _table.relname);
    EXECUTE format(
      'CREATE POLICY account_lifecycle_insert ON public.%I AS RESTRICTIVE FOR INSERT TO authenticated WITH CHECK (public.current_account_is_active())',
      _table.relname
    );

    EXECUTE format('DROP POLICY IF EXISTS account_lifecycle_update ON public.%I', _table.relname);
    EXECUTE format(
      'CREATE POLICY account_lifecycle_update ON public.%I AS RESTRICTIVE FOR UPDATE TO authenticated USING (public.current_account_is_active()) WITH CHECK (public.current_account_is_active())',
      _table.relname
    );

    EXECUTE format('DROP POLICY IF EXISTS account_lifecycle_delete ON public.%I', _table.relname);
    EXECUTE format(
      'CREATE POLICY account_lifecycle_delete ON public.%I AS RESTRICTIVE FOR DELETE TO authenticated USING (public.current_account_is_active())',
      _table.relname
    );
  END LOOP;
END;
$$;

-- Restricted users need this own-row channel to refresh their access notice.
CREATE TABLE public.account_lifecycle_refresh (
  user_id uuid PRIMARY KEY REFERENCES public.profiles(id) ON DELETE CASCADE,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.account_lifecycle_refresh ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.account_lifecycle_refresh FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE public.account_lifecycle_refresh TO authenticated;

CREATE POLICY account_lifecycle_refresh_own
  ON public.account_lifecycle_refresh
  FOR SELECT
  TO authenticated
  USING (user_id = auth.uid());

CREATE OR REPLACE FUNCTION public.notify_account_lifecycle_refresh()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  INSERT INTO public.account_lifecycle_refresh (user_id, updated_at)
  VALUES (NEW.id, now())
  ON CONFLICT (user_id)
  DO UPDATE SET updated_at = EXCLUDED.updated_at;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.notify_account_lifecycle_refresh() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER profiles_notify_account_lifecycle_refresh
AFTER UPDATE OF account_status ON public.profiles
FOR EACH ROW
WHEN (OLD.account_status IS DISTINCT FROM NEW.account_status)
EXECUTE FUNCTION public.notify_account_lifecycle_refresh();

CREATE OR REPLACE FUNCTION private.has_resource_purchase(
  _resource_type text,
  _resource_id uuid
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT public.account_is_active((SELECT auth.uid()))
    AND EXISTS (
      SELECT 1
      FROM public.resource_purchases AS purchase
      WHERE purchase.user_id = (SELECT auth.uid())
        AND purchase.resource_type = _resource_type
        AND purchase.resource_id = _resource_id
        AND purchase.status = 'success'
    )
$$;

CREATE OR REPLACE FUNCTION public.has_resource_access(_resource_type text, _resource_id uuid)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, private
AS $$
DECLARE
  _min_tier public.membership_tier;
BEGIN
  IF auth.uid() IS NULL OR NOT public.account_is_active(auth.uid()) THEN
    RETURN false;
  END IF;

  IF _resource_type = 'event' THEN
    SELECT min_tier_required INTO _min_tier FROM public.events WHERE id = _resource_id;
  ELSIF _resource_type = 'knowledge' THEN
    SELECT min_tier_required INTO _min_tier FROM public.knowledge_resources WHERE id = _resource_id;
  ELSIF _resource_type = 'deal' THEN
    SELECT min_tier_required INTO _min_tier FROM public.deal_opportunities WHERE id = _resource_id;
  ELSE
    RETURN false;
  END IF;

  IF _min_tier IS NULL THEN
    RETURN false;
  END IF;

  RETURN public.is_staff(auth.uid())
    OR private.has_resource_purchase(_resource_type, _resource_id)
    OR (
      public.is_active_member(auth.uid())
      AND public.tier_rank(public.current_tier(auth.uid())) >= public.tier_rank(_min_tier)
    );
END;
$$;

CREATE OR REPLACE FUNCTION public.get_event_virtual_link(_event_id uuid)
RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, private
AS $$
DECLARE
  _link text;
  _min public.membership_tier;
BEGIN
  IF auth.uid() IS NULL OR NOT public.account_is_active(auth.uid()) THEN
    RETURN NULL;
  END IF;

  SELECT virtual_link, min_tier_required
  INTO _link, _min
  FROM public.events
  WHERE id = _event_id;

  IF _link IS NULL THEN
    RETURN NULL;
  END IF;
  IF public.is_staff(auth.uid())
     OR EXISTS (
       SELECT 1 FROM public.events
       WHERE id = _event_id AND created_by = auth.uid()
     )
     OR private.has_resource_purchase('event', _event_id)
     OR (
       public.is_active_member(auth.uid())
       AND public.tier_rank(public.current_tier(auth.uid())) >= public.tier_rank(_min)
     ) THEN
    RETURN _link;
  END IF;

  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.get_event_registration_link(_event_id uuid)
RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, private
AS $$
DECLARE
  _link text;
  _min public.membership_tier;
BEGIN
  IF auth.uid() IS NULL OR NOT public.account_is_active(auth.uid()) THEN
    RETURN NULL;
  END IF;

  SELECT registration_link, min_tier_required
  INTO _link, _min
  FROM public.events
  WHERE id = _event_id;

  IF _link IS NULL THEN
    RETURN NULL;
  END IF;
  IF public.is_staff(auth.uid())
     OR EXISTS (
       SELECT 1 FROM public.events
       WHERE id = _event_id AND created_by = auth.uid()
     )
     OR private.has_resource_purchase('event', _event_id)
     OR (
       public.is_active_member(auth.uid())
       AND public.tier_rank(public.current_tier(auth.uid())) >= public.tier_rank(_min)
     ) THEN
    RETURN _link;
  END IF;

  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.get_event_details(_event_id uuid)
RETURNS SETOF public.events
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, private
AS $$
  SELECT event.*
  FROM public.events AS event
  WHERE event.id = _event_id
    AND auth.uid() IS NOT NULL
    AND public.account_is_active(auth.uid())
    AND (
      public.is_staff(auth.uid())
      OR event.created_by = auth.uid()
      OR public.has_resource_access('event', event.id)
    )
$$;

CREATE OR REPLACE FUNCTION public.get_deal_room_items()
RETURNS TABLE (
  id uuid,
  title text,
  enterprise_name text,
  sector text,
  status public.deal_status,
  category text,
  min_tier_required public.membership_tier,
  created_at timestamptz,
  access_price_kobo integer,
  can_access boolean,
  description text,
  currency text,
  ticket_size_min numeric,
  ticket_size_max numeric,
  instrument_type public.instrument_type
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, private
AS $$
  SELECT
    deal.id,
    deal.title,
    deal.enterprise_name,
    deal.sector,
    deal.status,
    deal.category,
    deal.min_tier_required,
    deal.created_at,
    deal.access_price_kobo,
    access.can_access,
    CASE WHEN access.can_access THEN deal.description ELSE NULL END,
    CASE WHEN access.can_access THEN deal.currency ELSE NULL END,
    CASE WHEN access.can_access THEN deal.ticket_size_min ELSE NULL END,
    CASE WHEN access.can_access THEN deal.ticket_size_max ELSE NULL END,
    CASE WHEN access.can_access THEN deal.instrument_type ELSE NULL END
  FROM public.deal_opportunities AS deal
  CROSS JOIN LATERAL (
    SELECT
      public.is_staff((SELECT auth.uid()))
      OR (
        public.is_active_member((SELECT auth.uid()))
        AND public.tier_rank(public.current_tier((SELECT auth.uid())))
          >= public.tier_rank(deal.min_tier_required)
      )
      OR private.has_resource_purchase('deal', deal.id) AS can_access
  ) AS access
  WHERE (SELECT auth.uid()) IS NOT NULL
    AND public.account_is_active((SELECT auth.uid()))
    AND (
      access.can_access
      OR (deal.access_price_kobo IS NOT NULL AND deal.status = 'open')
    )
  ORDER BY deal.created_at DESC
$$;

CREATE OR REPLACE FUNCTION public.increment_resource_download(_resource_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF auth.uid() IS NOT NULL AND NOT public.account_is_active(auth.uid()) THEN
    RAISE EXCEPTION 'account access is restricted';
  END IF;

  UPDATE public.knowledge_resources
  SET downloads_count = downloads_count + 1
  WHERE id = _resource_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.start_membership_trial(_tier public.membership_tier)
RETURNS timestamptz
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  _profile public.profiles%ROWTYPE;
  _expires_at timestamptz;
BEGIN
  IF auth.uid() IS NULL OR NOT public.account_is_active(auth.uid()) THEN
    RAISE EXCEPTION 'account access is restricted';
  END IF;

  IF _tier = 'observer' THEN
    RAISE EXCEPTION 'Observer membership does not use a trial';
  END IF;

  SELECT *
  INTO _profile
  FROM public.profiles
  WHERE id = auth.uid()
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'profile not found';
  END IF;
  IF _profile.membership_status <> 'active' THEN
    RAISE EXCEPTION 'only active members can start a membership trial';
  END IF;
  IF _profile.crm_stage = 'applicant'
     AND NULLIF(_profile.application_data->>'submitted_at', '') IS NULL THEN
    RAISE EXCEPTION 'complete onboarding before starting a membership trial';
  END IF;
  IF _profile.membership_trial_started_at IS NOT NULL THEN
    IF _profile.membership_trial_tier = _tier
       AND _profile.membership_trial_expired_at IS NULL
       AND _profile.membership_expires_at IS NULL
       AND _profile.membership_trial_expires_at > now() THEN
      RETURN _profile.membership_trial_expires_at;
    END IF;
    RAISE EXCEPTION 'the membership trial has already been used';
  END IF;
  IF _profile.membership_tier <> 'observer' THEN
    RAISE EXCEPTION 'only Observer members can start a membership trial';
  END IF;

  _expires_at := now() + interval '3 months';

  UPDATE public.profiles
  SET membership_tier = _tier,
      membership_status = 'active',
      membership_expires_at = NULL,
      membership_trial_started_at = now(),
      membership_trial_expires_at = _expires_at,
      membership_trial_expired_at = NULL,
      membership_trial_tier = _tier
  WHERE id = _profile.id;

  RETURN _expires_at;
END;
$$;

CREATE OR REPLACE FUNCTION public.change_membership_trial_tier(_tier public.membership_tier)
RETURNS timestamptz
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  _profile public.profiles%ROWTYPE;
BEGIN
  IF auth.uid() IS NULL OR NOT public.account_is_active(auth.uid()) THEN
    RAISE EXCEPTION 'account access is restricted';
  END IF;

  SELECT *
  INTO _profile
  FROM public.profiles
  WHERE id = auth.uid()
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'profile not found';
  END IF;
  IF _profile.membership_status <> 'active' THEN
    RAISE EXCEPTION 'only active members can change their trial tier';
  END IF;
  IF _profile.membership_trial_started_at IS NULL
     OR _profile.membership_trial_expired_at IS NOT NULL
     OR _profile.membership_expires_at IS NOT NULL
     OR _profile.membership_trial_expires_at IS NULL
     OR _profile.membership_trial_expires_at <= now()
     OR _profile.membership_trial_tier IS NULL
     OR _profile.membership_tier IS DISTINCT FROM _profile.membership_trial_tier THEN
    RAISE EXCEPTION 'an active free membership trial is required to change tiers';
  END IF;

  IF _profile.membership_tier IS DISTINCT FROM _tier THEN
    UPDATE public.profiles
    SET membership_tier = _tier,
        membership_trial_tier = _tier
    WHERE id = _profile.id;
  END IF;

  RETURN _profile.membership_trial_expires_at;
END;
$$;

CREATE OR REPLACE FUNCTION public.submit_application(
  _user_id uuid,
  _full_name text,
  _organisation_name text,
  _organisation_type public.org_type,
  _role_title text,
  _location text,
  _website_url text,
  _linkedin_url text,
  _phone text,
  _sdg_focus text[],
  _sectors text[],
  _bio text,
  _application_data jsonb
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  _status public.membership_status;
  _saved_application_data jsonb;
  _crm_stage text;
BEGIN
  IF NOT public.account_is_active(auth.uid()) THEN
    RAISE EXCEPTION 'account access is restricted';
  END IF;
  IF auth.uid() IS DISTINCT FROM _user_id AND NOT public.is_staff(auth.uid()) THEN
    RAISE EXCEPTION 'unauthorized';
  END IF;
  IF NOT public.account_is_active(_user_id) THEN
    RAISE EXCEPTION 'target account is restricted';
  END IF;

  SELECT membership_status, application_data, crm_stage
  INTO _status, _saved_application_data, _crm_stage
  FROM public.profiles
  WHERE id = _user_id;

  IF _status IS NULL THEN
    RAISE EXCEPTION 'profile not found';
  END IF;
  IF _status NOT IN ('pending', 'active')
     OR (
       _status = 'active'
       AND (
         _crm_stage IS NULL
         OR _crm_stage NOT IN ('lead', 'applicant')
         OR NULLIF(_saved_application_data->>'submitted_at', '') IS NOT NULL
       )
     ) THEN
    RAISE EXCEPTION 'application already processed';
  END IF;
  IF NULLIF(trim(_full_name), '') IS NULL
     OR NULLIF(trim(_organisation_name), '') IS NULL
     OR _organisation_type IS NULL
     OR NULLIF(trim(_role_title), '') IS NULL
     OR NULLIF(trim(_location), '') IS NULL THEN
    RAISE EXCEPTION 'complete all required onboarding fields';
  END IF;

  UPDATE public.profiles SET
    full_name = COALESCE(NULLIF(_full_name, ''), full_name),
    organisation_name = COALESCE(NULLIF(_organisation_name, ''), organisation_name),
    organisation_type = COALESCE(_organisation_type, organisation_type),
    role_title = COALESCE(NULLIF(_role_title, ''), role_title),
    location = COALESCE(NULLIF(_location, ''), location),
    website_url = NULLIF(_website_url, ''),
    linkedin_url = NULLIF(_linkedin_url, ''),
    phone = NULLIF(_phone, ''),
    sdg_focus = COALESCE(_sdg_focus, sdg_focus),
    sectors = COALESCE(_sectors, sectors),
    bio = NULLIF(_bio, ''),
    application_data = COALESCE(_application_data, application_data),
    membership_status = 'active',
    approved_at = COALESCE(approved_at, now()),
    approved_by = NULL,
    crm_stage = 'applicant'
  WHERE id = _user_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.request_tier_upgrade(
  _requested public.membership_tier,
  _note text DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  _uid uuid;
  _name text;
  _current public.membership_tier;
BEGIN
  _uid := auth.uid();
  IF _uid IS NULL OR NOT public.account_is_active(_uid) THEN
    RAISE EXCEPTION 'account access is restricted';
  END IF;

  SELECT full_name, membership_tier
  INTO _name, _current
  FROM public.profiles
  WHERE id = _uid;

  INSERT INTO public.notifications (recipient_id, type, title, message, link)
  SELECT
    ur.user_id,
    'admin_action',
    'Tier upgrade request',
    COALESCE(_name, 'A member') || ' requested upgrade from ' || _current::text || ' to ' || _requested::text
      || COALESCE(E'\n\nNote: ' || _note, ''),
    '/admin'
  FROM public.user_roles ur
  WHERE ur.role IN ('admin', 'super_admin');
END;
$$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime')
     AND NOT EXISTS (
       SELECT 1
       FROM pg_publication_tables
       WHERE pubname = 'supabase_realtime'
         AND schemaname = 'public'
         AND tablename = 'account_lifecycle_refresh'
     ) THEN
    EXECUTE 'ALTER PUBLICATION supabase_realtime ADD TABLE public.account_lifecycle_refresh';
  END IF;
END;
$$;