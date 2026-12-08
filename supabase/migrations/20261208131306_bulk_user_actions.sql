CREATE SCHEMA IF NOT EXISTS private;
REVOKE ALL ON SCHEMA private FROM PUBLIC, anon;
GRANT USAGE ON SCHEMA private TO authenticated, service_role;

CREATE TABLE public.admin_bulk_operations (
  operation_id uuid PRIMARY KEY,
  actor_id uuid NOT NULL REFERENCES public.profiles(id),
  action text NOT NULL,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.admin_bulk_operation_results (
  operation_id uuid NOT NULL REFERENCES public.admin_bulk_operations(operation_id) ON DELETE CASCADE,
  user_id uuid NOT NULL,
  status text NOT NULL CHECK (status IN ('success', 'skipped', 'failed')),
  reason text,
  old_value jsonb,
  new_value jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (operation_id, user_id)
);

CREATE TABLE public.bulk_message_queue (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  operation_id uuid NOT NULL REFERENCES public.admin_bulk_operations(operation_id) ON DELETE CASCADE,
  recipient_id uuid NOT NULL,
  email text NOT NULL,
  subject text NOT NULL,
  body text NOT NULL,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sending', 'sent', 'failed')),
  attempts integer NOT NULL DEFAULT 0,
  queued_at timestamptz NOT NULL DEFAULT now(),
  claimed_at timestamptz,
  sent_at timestamptz,
  last_error text,
  UNIQUE (operation_id, recipient_id)
);

CREATE INDEX bulk_message_queue_pending_idx
  ON public.bulk_message_queue (operation_id, status, queued_at);

ALTER TABLE public.admin_bulk_operations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.admin_bulk_operation_results ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.bulk_message_queue ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.admin_bulk_operations, public.admin_bulk_operation_results, public.bulk_message_queue
  FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.bulk_message_queue TO service_role;

CREATE OR REPLACE FUNCTION private.admin_bulk_users(
  _action text,
  _operation_id uuid,
  _user_ids uuid[],
  _filters jsonb,
  _excluded_ids uuid[],
  _after_id uuid,
  _params jsonb
)
RETURNS TABLE (
  id uuid,
  status text,
  reason text,
  old_value jsonb,
  new_value jsonb
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  _actor_id uuid := auth.uid();
  _ids uuid[];
  _user_id uuid;
  _profile record;
  _existing record;
  _result_status text;
  _result_reason text;
  _old_value jsonb;
  _new_value jsonb;
  _tier public.membership_tier;
  _cop_values public.cop_type[];
  _cop_texts text[];
  _all_cops text[];
  _channel text;
  _subject text;
  _body text;
  _personalized_subject text;
  _personalized_body text;
  _cop_mode text;
  _changed integer;
  _operation_inserted integer;
  _operation_metadata jsonb;
BEGIN
  IF _actor_id IS NULL OR NOT public.is_staff(_actor_id) THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;

  IF _operation_id IS NULL THEN
    RAISE EXCEPTION 'operation id is required';
  END IF;

  IF _action IS NULL OR _action NOT IN ('approve', 'suspend', 'reinstate', 'change_tier', 'assign_cop', 'send_message', 'delete') THEN
    RAISE EXCEPTION 'unsupported bulk action';
  END IF;

  IF _action = 'delete' AND NOT public.has_role(_actor_id, 'super_admin') THEN
    RAISE EXCEPTION 'Only a super admin can delete users.' USING ERRCODE = '42501';
  END IF;

  IF (_user_ids IS NULL) = (_filters IS NULL) THEN
    RAISE EXCEPTION 'provide either user ids or a matching filter query';
  END IF;

  IF _user_ids IS NOT NULL THEN
    IF cardinality(_user_ids) > 500 THEN
      RAISE EXCEPTION 'a batch cannot contain more than 500 users';
    END IF;
    SELECT COALESCE(array_agg(DISTINCT selected.user_id), ARRAY[]::uuid[])
    INTO _ids
    FROM unnest(_user_ids) AS selected(user_id)
    WHERE selected.user_id IS NOT NULL;
  ELSE
    SELECT COALESCE(array_agg(matched.id ORDER BY matched.id), ARRAY[]::uuid[])
    INTO _ids
    FROM (
      SELECT p.id
      FROM public.profiles AS p
      WHERE (_after_id IS NULL OR p.id > _after_id)
        AND NOT (p.id = ANY(COALESCE(_excluded_ids, ARRAY[]::uuid[])))
        AND (
          COALESCE(_filters->>'search', '') = ''
          OR position(
            lower(_filters->>'search') IN lower(concat_ws(
              ' ',
              COALESCE(p.full_name, ''),
              COALESCE(p.email, ''),
              COALESCE(p.organisation_name, ''),
              COALESCE(array_to_string(p.sectors, ' '), ''),
              COALESCE(array_to_string(p.crm_tags, ' '), '')
            ))
          ) > 0
        )
        AND (COALESCE(_filters->>'stage', 'all') = 'all' OR p.crm_stage = _filters->>'stage')
        AND (COALESCE(_filters->>'membership_status', 'all') = 'all' OR p.membership_status::text = _filters->>'membership_status')
        AND (COALESCE(_filters->>'tier', 'all') = 'all' OR p.membership_tier::text = _filters->>'tier')
        AND (COALESCE(_filters->>'tag', 'all') = 'all' OR COALESCE(p.crm_tags, ARRAY[]::text[]) @> ARRAY[_filters->>'tag'])
      ORDER BY p.id
      LIMIT 500
    ) AS matched;
  END IF;

  _operation_metadata := jsonb_build_object(
    'filters', _filters,
    'params', COALESCE(_params, '{}'::jsonb) - 'body'
  );
  IF _action = 'send_message' THEN
    _operation_metadata := _operation_metadata || jsonb_build_object(
      'body_hash', md5(COALESCE(_params->>'body', ''))
    );
  END IF;

  INSERT INTO public.admin_bulk_operations (operation_id, actor_id, action, metadata)
  VALUES (
    _operation_id,
    _actor_id,
    _action,
    _operation_metadata
  )
  ON CONFLICT (operation_id) DO NOTHING;
  GET DIAGNOSTICS _operation_inserted = ROW_COUNT;

  IF NOT EXISTS (
    SELECT 1
    FROM public.admin_bulk_operations AS operation
    WHERE operation.operation_id = _operation_id
      AND operation.actor_id = _actor_id
      AND operation.action = _action
      AND operation.metadata = _operation_metadata
  ) THEN
    RAISE EXCEPTION 'operation id is already in use';
  END IF;

  PERFORM 1
  FROM public.admin_bulk_operations AS operation
  WHERE operation.operation_id = _operation_id
  FOR UPDATE;

  IF _operation_inserted = 1 THEN
    INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, metadata)
    VALUES (
      _actor_id,
      'users.bulk.' || _action,
      'bulk_operation',
      _operation_id,
      _operation_metadata
    );
  END IF;

  IF _action = 'suspend' AND NULLIF(BTRIM(_params->>'reason'), '') IS NULL THEN
    RAISE EXCEPTION 'a suspension reason is required';
  END IF;
  IF _action = 'suspend' AND length(BTRIM(_params->>'reason')) > 500 THEN
    RAISE EXCEPTION 'the suspension reason is too long';
  END IF;
  IF _action = 'suspend' AND length(COALESCE(_params->>'notes', '')) > 2000 THEN
    RAISE EXCEPTION 'suspension notes are too long';
  END IF;
  IF _action = 'change_tier' THEN
    IF COALESCE(_params->>'tier', '') NOT IN ('observer', 'anchor', 'growth_partner', 'contributor') THEN
      RAISE EXCEPTION 'unsupported membership tier';
    END IF;
    _tier := (_params->>'tier')::public.membership_tier;
  END IF;
  IF _action = 'assign_cop' THEN
    IF jsonb_typeof(_params->'cops') <> 'array' THEN
      RAISE EXCEPTION 'CoP choices must be an array';
    END IF;
    BEGIN
      SELECT array_agg(value::public.cop_type ORDER BY value)
      INTO _cop_values
      FROM jsonb_array_elements_text(_params->'cops') AS choices(value);
    EXCEPTION WHEN invalid_text_representation THEN
      RAISE EXCEPTION 'unsupported CoP';
    END;
    IF COALESCE(cardinality(_cop_values), 0) = 0 THEN
      RAISE EXCEPTION 'choose at least one CoP';
    END IF;
    _cop_mode := COALESCE(_params->>'cop_mode', 'add');
    IF _cop_mode NOT IN ('add', 'remove') THEN
      RAISE EXCEPTION 'unsupported CoP operation';
    END IF;
  END IF;
  IF _action = 'send_message' THEN
    _channel := COALESCE(_params->>'channel', '');
    _subject := NULLIF(BTRIM(_params->>'subject'), '');
    _body := NULLIF(BTRIM(_params->>'body'), '');
    IF _channel NOT IN ('email', 'in_app', 'both') OR _subject IS NULL OR _body IS NULL THEN
      RAISE EXCEPTION 'a valid channel, subject, and message body are required';
    END IF;
    IF length(_subject) > 200 OR length(_body) > 10000 THEN
      RAISE EXCEPTION 'message subject or body is too long';
    END IF;
  END IF;

  FOREACH _user_id IN ARRAY _ids LOOP
    SELECT result.status, result.reason, result.old_value, result.new_value
    INTO _existing
    FROM public.admin_bulk_operation_results AS result
    WHERE result.operation_id = _operation_id
      AND result.user_id = _user_id;

    IF FOUND THEN
      id := _user_id;
      status := _existing.status;
      reason := _existing.reason;
      old_value := _existing.old_value;
      new_value := _existing.new_value;
      RETURN NEXT;
      CONTINUE;
    END IF;

    _result_status := 'skipped';
    _result_reason := NULL;
    _old_value := NULL;
    _new_value := NULL;

    BEGIN
      SELECT p.id, p.full_name, p.email, p.membership_status, p.membership_tier,
             p.account_status, p.account_deleted_at, p.approved_at, p.approved_by
      INTO _profile
      FROM public.profiles AS p
      WHERE p.id = _user_id
      FOR UPDATE;

      IF NOT FOUND THEN
        _result_reason := 'User no longer exists.';
      ELSIF _action = 'approve' THEN
        _old_value := jsonb_build_object(
          'membership_status', _profile.membership_status,
          'approved_at', _profile.approved_at,
          'approved_by', _profile.approved_by
        );
        IF _profile.membership_status <> 'pending' THEN
          _result_reason := 'Membership status is not pending.';
        ELSE
          UPDATE public.profiles
          SET membership_status = 'active',
              approved_at = COALESCE(approved_at, now()),
              approved_by = _actor_id
          WHERE profiles.id = _user_id;
          _result_status := 'success';
          _new_value := jsonb_build_object(
            'membership_status', 'active',
            'approved_at', COALESCE(_profile.approved_at, now()),
            'approved_by', _actor_id
          );
        END IF;
      ELSIF _action IN ('suspend', 'reinstate') THEN
        _old_value := to_jsonb(_profile.membership_status);
        IF _user_id = _actor_id THEN
          _result_reason := 'You cannot change your own membership status.';
        ELSIF EXISTS (
          SELECT 1 FROM public.user_roles AS ur
          WHERE ur.user_id = _user_id AND ur.role IN ('admin', 'super_admin')
        ) THEN
          _result_reason := 'Admin accounts cannot be suspended or reinstated in bulk.';
        ELSIF _action = 'suspend' AND _profile.membership_status = 'suspended' THEN
          _result_reason := 'Membership is already suspended.';
        ELSIF _action = 'reinstate' AND _profile.membership_status <> 'suspended' THEN
          _result_reason := 'Membership is not suspended.';
        ELSE
          UPDATE public.profiles
          SET membership_status = CASE WHEN _action = 'suspend' THEN 'suspended'::public.membership_status ELSE 'active'::public.membership_status END
          WHERE profiles.id = _user_id;
          _result_status := 'success';
          _new_value := to_jsonb(CASE WHEN _action = 'suspend' THEN 'suspended' ELSE 'active' END);
        END IF;
      ELSIF _action = 'change_tier' THEN
        _old_value := to_jsonb(_profile.membership_tier);
        IF _profile.membership_tier = _tier THEN
          _result_reason := 'User is already on this tier.';
        ELSE
          UPDATE public.profiles SET membership_tier = _tier WHERE profiles.id = _user_id;
          _result_status := 'success';
          _new_value := to_jsonb(_tier);
        END IF;
      ELSIF _action = 'assign_cop' THEN
        _changed := 0;
        SELECT COALESCE(array_agg(cm.cop::text ORDER BY cm.cop::text), ARRAY[]::text[])
        INTO _cop_texts
        FROM public.cop_memberships AS cm
        WHERE cm.member_id = _user_id AND cm.cop = ANY(_cop_values);

        IF _cop_mode = 'add' THEN
          INSERT INTO public.cop_memberships (member_id, cop)
          SELECT _user_id, choice
          FROM unnest(_cop_values) AS choice
          ON CONFLICT (member_id, cop) DO NOTHING;
          GET DIAGNOSTICS _changed = ROW_COUNT;
        ELSE
          DELETE FROM public.cop_memberships AS cm
          WHERE cm.member_id = _user_id AND cm.cop = ANY(_cop_values);
          GET DIAGNOSTICS _changed = ROW_COUNT;
        END IF;

        SELECT COALESCE(array_agg(cm.cop::text ORDER BY cm.cop::text), ARRAY[]::text[])
        INTO _all_cops
        FROM public.cop_memberships AS cm
        WHERE cm.member_id = _user_id;

        IF _changed > 0 THEN
          _result_status := 'success';
          _new_value := to_jsonb(_all_cops);
          _old_value := to_jsonb(_cop_texts);
        ELSE
          _result_reason := CASE WHEN _cop_mode = 'add' THEN 'User is already in the selected CoP(s).' ELSE 'User is not in the selected CoP(s).' END;
        END IF;
      ELSIF _action = 'send_message' THEN
        IF _channel IN ('email', 'both')
           AND COALESCE(_profile.email, '') !~* '^[[:alnum:]._%+-]+@[[:alnum:].-]+\.[[:alpha:]]{2,}$' THEN
          _result_reason := 'User has no valid email address.';
        ELSE
          _personalized_subject := replace(
            replace(_subject, '{{name}}', COALESCE(NULLIF(BTRIM(_profile.full_name), ''), _profile.email, 'there')),
            '{{email}}',
            COALESCE(_profile.email, '')
          );
          _personalized_body := replace(
            replace(_body, '{{name}}', COALESCE(NULLIF(BTRIM(_profile.full_name), ''), _profile.email, 'there')),
            '{{email}}',
            COALESCE(_profile.email, '')
          );

          IF _channel IN ('in_app', 'both') THEN
            INSERT INTO public.notifications (recipient_id, type, title, message)
            VALUES (_user_id, 'bulk_message', _personalized_subject, _personalized_body);
          END IF;
          IF _channel IN ('email', 'both') THEN
            INSERT INTO public.bulk_message_queue (operation_id, recipient_id, email, subject, body)
            VALUES (_operation_id, _user_id, _profile.email, _personalized_subject, _personalized_body)
            ON CONFLICT (operation_id, recipient_id) DO NOTHING;
          END IF;
          _result_status := 'success';
          _new_value := jsonb_build_object('channel', _channel, 'subject', _personalized_subject, 'delivery', 'queued');
        END IF;
      ELSIF _action = 'delete' THEN
        _old_value := jsonb_build_object('account_status', _profile.account_status);
        IF _user_id = _actor_id THEN
          _result_reason := 'You cannot delete your own account.';
        ELSIF EXISTS (
          SELECT 1 FROM public.user_roles AS ur
          WHERE ur.user_id = _user_id AND ur.role IN ('admin', 'super_admin')
        ) THEN
          _result_reason := 'Admin accounts cannot be deleted.';
        ELSIF _profile.account_status = 'deleted' THEN
          _result_reason := 'Account is already deleted.';
        ELSE
          UPDATE public.profiles
          SET account_status = 'deleted',
              account_status_reason = 'Soft-deleted by bulk user management.',
              account_status_updated_at = now(),
              account_status_updated_by = _actor_id,
              account_deleted_at = COALESCE(account_deleted_at, now())
          WHERE profiles.id = _user_id;
          _result_status := 'success';
          _new_value := jsonb_build_object('account_status', 'deleted');
        END IF;
      END IF;

      IF _result_status = 'success' THEN
        INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, metadata)
        VALUES (
          _actor_id,
          'users.bulk.' || _action,
          'profile',
          _user_id,
          jsonb_build_object(
            'operation_id', _operation_id,
            'old_value', _old_value,
            'new_value', _new_value,
            'reason', NULLIF(BTRIM(_params->>'reason'), ''),
            'notes', NULLIF(BTRIM(_params->>'notes'), '')
          )
        );
      END IF;
    EXCEPTION WHEN OTHERS THEN
      _result_status := 'failed';
      _result_reason := SQLERRM;
      _old_value := NULL;
      _new_value := NULL;
    END;

    INSERT INTO public.admin_bulk_operation_results (
      operation_id, user_id, status, reason, old_value, new_value
    )
    VALUES (_operation_id, _user_id, _result_status, _result_reason, _old_value, _new_value);

    id := _user_id;
    status := _result_status;
    reason := _result_reason;
    old_value := _old_value;
    new_value := _new_value;
    RETURN NEXT;
  END LOOP;
END;
$$;

REVOKE ALL ON FUNCTION private.admin_bulk_users(text, uuid, uuid[], jsonb, uuid[], uuid, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION private.admin_bulk_users(text, uuid, uuid[], jsonb, uuid[], uuid, jsonb) TO authenticated;

CREATE OR REPLACE FUNCTION public.admin_bulk_users(
  _action text,
  _operation_id uuid,
  _user_ids uuid[],
  _filters jsonb,
  _excluded_ids uuid[],
  _after_id uuid,
  _params jsonb
)
RETURNS TABLE (
  id uuid,
  status text,
  reason text,
  old_value jsonb,
  new_value jsonb
)
LANGUAGE sql
SECURITY INVOKER
SET search_path = ''
AS $$
  SELECT * FROM private.admin_bulk_users(
    _action, _operation_id, _user_ids, _filters, _excluded_ids, _after_id, _params
  );
$$;

REVOKE ALL ON FUNCTION public.admin_bulk_users(text, uuid, uuid[], jsonb, uuid[], uuid, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_bulk_users(text, uuid, uuid[], jsonb, uuid[], uuid, jsonb) TO authenticated;

CREATE OR REPLACE FUNCTION private.admin_queue_message_test(_subject text, _body text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  _actor_id uuid := auth.uid();
  _operation_id uuid := gen_random_uuid();
  _email text;
  _subject_text text := NULLIF(BTRIM(_subject), '');
  _body_text text := NULLIF(BTRIM(_body), '');
BEGIN
  IF _actor_id IS NULL OR NOT public.is_staff(_actor_id) THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  IF _subject_text IS NULL OR _body_text IS NULL OR length(_subject_text) > 200 OR length(_body_text) > 10000 THEN
    RAISE EXCEPTION 'a subject and message body are required';
  END IF;

  SELECT p.email INTO _email
  FROM public.profiles AS p
  WHERE p.id = _actor_id;
  IF COALESCE(_email, '') !~* '^[[:alnum:]._%+-]+@[[:alnum:].-]+\.[[:alpha:]]{2,}$' THEN
    RAISE EXCEPTION 'Your account does not have a valid email address.';
  END IF;

  INSERT INTO public.admin_bulk_operations (operation_id, actor_id, action, metadata)
  VALUES (
    _operation_id,
    _actor_id,
    'send_message_test',
    jsonb_build_object('subject', _subject_text, 'body_hash', md5(_body_text))
  );
  INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, metadata)
  VALUES (
    _actor_id,
    'users.bulk.send_message_test',
    'bulk_operation',
    _operation_id,
    jsonb_build_object('subject', _subject_text, 'body_hash', md5(_body_text))
  );
  INSERT INTO public.bulk_message_queue (operation_id, recipient_id, email, subject, body)
  VALUES (_operation_id, _actor_id, _email, '[Test] ' || _subject_text, _body_text);
  INSERT INTO public.admin_bulk_operation_results (
    operation_id, user_id, status, reason, new_value
  )
  VALUES (
    _operation_id, _actor_id, 'success', 'Test email queued.',
    jsonb_build_object('channel', 'email', 'delivery', 'queued')
  );
  INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, metadata)
  VALUES (
    _actor_id,
    'users.bulk.send_message_test',
    'profile',
    _actor_id,
    jsonb_build_object('operation_id', _operation_id, 'channel', 'email', 'subject', _subject_text)
  );

  RETURN _operation_id;
END;
$$;

REVOKE ALL ON FUNCTION private.admin_queue_message_test(text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION private.admin_queue_message_test(text, text) TO authenticated;

CREATE OR REPLACE FUNCTION public.admin_queue_message_test(_subject text, _body text)
RETURNS uuid
LANGUAGE sql
SECURITY INVOKER
SET search_path = ''
AS $$
  SELECT private.admin_queue_message_test(_subject, _body);
$$;

REVOKE ALL ON FUNCTION public.admin_queue_message_test(text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_queue_message_test(text, text) TO authenticated;

CREATE OR REPLACE FUNCTION private.claim_bulk_message_queue(_operation_id uuid, _actor_id uuid, _limit integer)
RETURNS TABLE (
  id uuid,
  recipient_id uuid,
  email text,
  subject text,
  body text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF COALESCE(auth.jwt()->>'role', '') <> 'service_role' THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.admin_bulk_operations AS operation
    WHERE operation.operation_id = _operation_id AND operation.actor_id = _actor_id
  ) THEN
    RAISE EXCEPTION 'bulk operation not found' USING ERRCODE = '42501';
  END IF;
  IF _limit < 1 OR _limit > 25 THEN
    RAISE EXCEPTION 'queue batch size must be between 1 and 25';
  END IF;

  RETURN QUERY
  WITH candidates AS (
    SELECT queue.id
    FROM public.bulk_message_queue AS queue
    WHERE queue.operation_id = _operation_id
      AND EXISTS (
        SELECT 1 FROM public.admin_bulk_operations AS operation
        WHERE operation.operation_id = queue.operation_id AND operation.actor_id = _actor_id
      )
      AND queue.attempts < 5
      AND (
        queue.status = 'queued'
        OR (queue.status = 'sending' AND queue.claimed_at < now() - interval '15 minutes')
      )
    ORDER BY queue.queued_at, queue.id
    LIMIT _limit
    FOR UPDATE SKIP LOCKED
  )
  UPDATE public.bulk_message_queue AS queue
  SET status = 'sending',
      attempts = queue.attempts + 1,
      claimed_at = now(),
      last_error = NULL
  FROM candidates
  WHERE queue.id = candidates.id
  RETURNING queue.id, queue.recipient_id, queue.email, queue.subject, queue.body;
END;
$$;

CREATE OR REPLACE FUNCTION private.finish_bulk_message_queue(
  _queue_id uuid,
  _actor_id uuid,
  _sent boolean,
  _error text
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  _queue public.bulk_message_queue%ROWTYPE;
BEGIN
  IF COALESCE(auth.jwt()->>'role', '') <> 'service_role' THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;

  UPDATE public.bulk_message_queue
  SET status = CASE WHEN _sent THEN 'sent' ELSE 'failed' END,
      sent_at = CASE WHEN _sent THEN now() ELSE NULL END,
      last_error = CASE WHEN _sent THEN NULL ELSE left(COALESCE(_error, 'Email delivery failed.'), 1000) END
  WHERE bulk_message_queue.id = _queue_id
    AND bulk_message_queue.status = 'sending'
    AND EXISTS (
      SELECT 1 FROM public.admin_bulk_operations AS operation
      WHERE operation.operation_id = bulk_message_queue.operation_id
        AND operation.actor_id = _actor_id
    )
  RETURNING * INTO _queue;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  IF NOT _sent THEN
    UPDATE public.admin_bulk_operation_results
    SET status = 'failed',
        reason = left(COALESCE(_error, 'Email delivery failed.'), 1000)
    WHERE operation_id = _queue.operation_id
      AND user_id = _queue.recipient_id
      AND status = 'success';
    INSERT INTO public.admin_audit_log (actor_id, action, target_type, target_id, metadata)
    SELECT operation.actor_id,
           'users.bulk.message_delivery_failed',
           'profile',
           _queue.recipient_id,
           jsonb_build_object(
             'operation_id', _queue.operation_id,
             'queue_id', _queue.id,
             'error', left(COALESCE(_error, 'Email delivery failed.'), 1000)
           )
    FROM public.admin_bulk_operations AS operation
    WHERE operation.operation_id = _queue.operation_id;
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION private.claim_bulk_message_queue(uuid, uuid, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION private.finish_bulk_message_queue(uuid, uuid, boolean, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.claim_bulk_message_queue(uuid, uuid, integer) TO service_role;
GRANT EXECUTE ON FUNCTION private.finish_bulk_message_queue(uuid, uuid, boolean, text) TO service_role;

CREATE OR REPLACE FUNCTION public.claim_bulk_message_queue(_operation_id uuid, _actor_id uuid, _limit integer)
RETURNS TABLE (id uuid, recipient_id uuid, email text, subject text, body text)
LANGUAGE sql
SECURITY INVOKER
SET search_path = ''
AS $$
  SELECT * FROM private.claim_bulk_message_queue(_operation_id, _actor_id, _limit);
$$;

CREATE OR REPLACE FUNCTION public.finish_bulk_message_queue(_queue_id uuid, _actor_id uuid, _sent boolean, _error text)
RETURNS void
LANGUAGE sql
SECURITY INVOKER
SET search_path = ''
AS $$
  SELECT private.finish_bulk_message_queue(_queue_id, _actor_id, _sent, _error);
$$;

REVOKE ALL ON FUNCTION public.claim_bulk_message_queue(uuid, uuid, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.finish_bulk_message_queue(uuid, uuid, boolean, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_bulk_message_queue(uuid, uuid, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.finish_bulk_message_queue(uuid, uuid, boolean, text) TO service_role;