CREATE INDEX IF NOT EXISTS profiles_joined_at_idx
  ON public.profiles (joined_at);

CREATE INDEX IF NOT EXISTS profiles_last_active_at_idx
  ON public.profiles (last_active_at);

CREATE INDEX IF NOT EXISTS membership_payments_success_paid_at_idx
  ON public.membership_payments (COALESCE(paid_at, created_at))
  WHERE status = 'success';

CREATE INDEX IF NOT EXISTS resource_purchases_success_paid_at_idx
  ON public.resource_purchases (COALESCE(paid_at, created_at))
  WHERE status = 'success';

CREATE OR REPLACE FUNCTION public.admin_overview_analytics(
  _from date,
  _to date,
  _compare text,
  _granularity text
)
RETURNS TABLE (
  total_users bigint,
  active_members_30d bigint,
  revenue_kobo bigint,
  previous_revenue_kobo bigint,
  orders bigint,
  previous_orders bigint,
  signups bigint,
  previous_signups bigint,
  resolved_granularity text,
  revenue_series jsonb,
  signup_series jsonb
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_start timestamptz;
  v_end timestamptz;
  v_previous_start timestamptz;
  v_previous_end timestamptz;
  v_period_interval interval;
  v_period_days integer;
  v_bucket_count integer := 0;
  v_bucket_start timestamptz;
  v_granularity text;
  v_compare boolean;
BEGIN
  IF NOT public.is_staff(auth.uid()) THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;

  IF _from IS NULL OR _to IS NULL OR _to < _from THEN
    RAISE EXCEPTION 'invalid date range' USING ERRCODE = '22023';
  END IF;

  IF _compare IS NULL OR _compare NOT IN ('previous', 'none') THEN
    RAISE EXCEPTION 'invalid comparison mode' USING ERRCODE = '22023';
  END IF;

  IF _granularity IS NULL
    OR _granularity NOT IN ('auto', 'hourly', 'daily', 'weekly', 'monthly') THEN
    RAISE EXCEPTION 'invalid granularity' USING ERRCODE = '22023';
  END IF;

  v_start := _from::timestamp AT TIME ZONE 'Africa/Lagos';
  v_end := (_to + 1)::timestamp AT TIME ZONE 'Africa/Lagos';
  v_period_interval := v_end - v_start;
  v_period_days := _to - _from + 1;
  v_previous_start := v_start - v_period_interval;
  v_previous_end := v_start;
  v_compare := _compare = 'previous';

  v_granularity := CASE
    WHEN _granularity <> 'auto' THEN _granularity
    WHEN v_period_days <= 2 THEN 'hourly'
    WHEN v_period_days <= 90 THEN 'daily'
    WHEN v_period_days <= 365 THEN 'weekly'
    ELSE 'monthly'
  END;

  IF v_granularity = 'hourly' THEN
    v_bucket_count := CEIL(EXTRACT(EPOCH FROM v_period_interval) / 3600)::integer;
  ELSIF v_granularity = 'daily' THEN
    v_bucket_count := v_period_days;
  ELSIF v_granularity = 'weekly' THEN
    v_bucket_count := CEIL(v_period_days / 7.0)::integer;
  ELSE
    LOOP
      v_bucket_start := v_start + make_interval(months => v_bucket_count);
      EXIT WHEN v_bucket_start >= v_end;
      v_bucket_count := v_bucket_count + 1;
    END LOOP;
  END IF;

  IF v_bucket_count < 1 OR v_bucket_count > 1000 THEN
    RAISE EXCEPTION 'selected granularity would produce too many chart buckets'
      USING ERRCODE = '22023';
  END IF;

  RETURN QUERY
  WITH bucket_indices AS (
    SELECT generate_series(0, v_bucket_count - 1) AS bucket_index
  ),
  bucket_ranges_base AS (
    SELECT
      bucket_index,
      CASE v_granularity
        WHEN 'hourly' THEN v_start + bucket_index * interval '1 hour'
        WHEN 'daily' THEN v_start + bucket_index * interval '1 day'
        WHEN 'weekly' THEN v_start + bucket_index * interval '7 days'
        ELSE v_start + make_interval(months => bucket_index)
      END AS current_start,
      LEAST(
        CASE v_granularity
          WHEN 'hourly' THEN v_start + (bucket_index + 1) * interval '1 hour'
          WHEN 'daily' THEN v_start + (bucket_index + 1) * interval '1 day'
          WHEN 'weekly' THEN v_start + (bucket_index + 1) * interval '7 days'
          ELSE v_start + make_interval(months => bucket_index + 1)
        END,
        v_end
      ) AS current_end
    FROM bucket_indices
  ),
  bucket_ranges AS (
    SELECT
      bucket_index,
      current_start,
      current_end,
      CASE WHEN v_compare
        THEN v_previous_start + (current_start - v_start)
      END AS previous_start,
      CASE WHEN v_compare
        THEN LEAST(v_previous_start + (current_end - v_start), v_previous_end)
      END AS previous_end
    FROM bucket_ranges_base
  ),
  revenue_events AS (
    SELECT COALESCE(paid_at, created_at) AS event_at, amount_kobo::bigint AS amount_kobo, false AS is_order
    FROM public.membership_payments
    WHERE status = 'success'
      AND COALESCE(paid_at, created_at) >= CASE WHEN v_compare THEN v_previous_start ELSE v_start END
      AND COALESCE(paid_at, created_at) < v_end
    UNION ALL
    SELECT COALESCE(paid_at, created_at) AS event_at, amount_kobo::bigint AS amount_kobo, true AS is_order
    FROM public.resource_purchases
    WHERE status = 'success'
      AND COALESCE(paid_at, created_at) >= CASE WHEN v_compare THEN v_previous_start ELSE v_start END
      AND COALESCE(paid_at, created_at) < v_end
  ),
  revenue_by_bucket AS (
    SELECT
      bucket.bucket_index,
      COALESCE(SUM(event.amount_kobo) FILTER (
        WHERE event.event_at >= bucket.current_start
          AND event.event_at < bucket.current_end
      ), 0)::bigint AS current_revenue,
      CASE WHEN v_compare THEN COALESCE(SUM(event.amount_kobo) FILTER (
        WHERE event.event_at >= bucket.previous_start
          AND event.event_at < bucket.previous_end
      ), 0)::bigint END AS previous_revenue,
      COUNT(*) FILTER (
        WHERE event.is_order
          AND event.event_at >= bucket.current_start
          AND event.event_at < bucket.current_end
      ) AS current_orders,
      CASE WHEN v_compare THEN COUNT(*) FILTER (
        WHERE event.is_order
          AND event.event_at >= bucket.previous_start
          AND event.event_at < bucket.previous_end
      ) END AS previous_orders
    FROM bucket_ranges AS bucket
    LEFT JOIN revenue_events AS event
      ON (
        event.event_at >= bucket.current_start
        AND event.event_at < bucket.current_end
      )
      OR (
        v_compare
        AND event.event_at >= bucket.previous_start
        AND event.event_at < bucket.previous_end
      )
    GROUP BY bucket.bucket_index
  ),
  signup_events AS (
    SELECT joined_at AS event_at
    FROM public.profiles
    WHERE joined_at >= CASE WHEN v_compare THEN v_previous_start ELSE v_start END
      AND joined_at < v_end
  ),
  signups_by_bucket AS (
    SELECT
      bucket.bucket_index,
      COUNT(event.event_at) FILTER (
        WHERE event.event_at >= bucket.current_start
          AND event.event_at < bucket.current_end
      ) AS current_signups,
      CASE WHEN v_compare THEN COUNT(event.event_at) FILTER (
        WHERE event.event_at >= bucket.previous_start
          AND event.event_at < bucket.previous_end
      ) END AS previous_signups
    FROM bucket_ranges AS bucket
    LEFT JOIN signup_events AS event
      ON (
        event.event_at >= bucket.current_start
        AND event.event_at < bucket.current_end
      )
      OR (
        v_compare
        AND event.event_at >= bucket.previous_start
        AND event.event_at < bucket.previous_end
      )
    GROUP BY bucket.bucket_index
  ),
  aggregate_metrics AS (
    SELECT
      (SELECT COUNT(*) FROM public.profiles)::bigint AS total_users,
      (SELECT COUNT(*) FROM public.profiles
        WHERE last_active_at >= now() - interval '30 days'
          AND last_active_at < now())::bigint AS active_members_30d,
      COALESCE((
        SELECT SUM(bucket_totals.current_revenue)
        FROM revenue_by_bucket AS bucket_totals
      ), 0)::bigint AS revenue_kobo,
      CASE WHEN v_compare THEN
        (
          SELECT COALESCE(SUM(bucket_totals.previous_revenue), 0)::bigint
          FROM revenue_by_bucket AS bucket_totals
        )
      END AS previous_revenue_kobo,
      COALESCE((
        SELECT SUM(bucket_totals.current_orders)
        FROM revenue_by_bucket AS bucket_totals
      ), 0)::bigint AS orders,
      CASE WHEN v_compare THEN
        (
          SELECT COALESCE(SUM(bucket_totals.previous_orders), 0)::bigint
          FROM revenue_by_bucket AS bucket_totals
        )
      END AS previous_orders,
      COALESCE((
        SELECT SUM(bucket_totals.current_signups)
        FROM signups_by_bucket AS bucket_totals
      ), 0)::bigint AS signups,
      CASE WHEN v_compare THEN
        (
          SELECT COALESCE(SUM(bucket_totals.previous_signups), 0)::bigint
          FROM signups_by_bucket AS bucket_totals
        )
      END AS previous_signups
  ),
  revenue_json AS (
    SELECT COALESCE(
      jsonb_agg(
        jsonb_build_object(
          'bucketIndex', bucket.bucket_index,
          'start', bucket.current_start,
          'end', bucket.current_end,
          'previousStart', CASE WHEN v_compare
            THEN bucket.previous_start END,
          'previousEnd', CASE WHEN v_compare
            THEN bucket.previous_end END,
          'currentValue', bucket_values.current_revenue,
          'previousValue', bucket_values.previous_revenue
        ) ORDER BY bucket.bucket_index
      ),
      '[]'::jsonb
    ) AS series
    FROM bucket_ranges AS bucket
    JOIN revenue_by_bucket AS bucket_values USING (bucket_index)
  ),
  signup_json AS (
    SELECT COALESCE(
      jsonb_agg(
        jsonb_build_object(
          'bucketIndex', bucket.bucket_index,
          'start', bucket.current_start,
          'end', bucket.current_end,
          'previousStart', CASE WHEN v_compare
            THEN bucket.previous_start END,
          'previousEnd', CASE WHEN v_compare
            THEN bucket.previous_end END,
          'currentValue', bucket_values.current_signups,
          'previousValue', bucket_values.previous_signups
        ) ORDER BY bucket.bucket_index
      ),
      '[]'::jsonb
    ) AS series
    FROM bucket_ranges AS bucket
    JOIN signups_by_bucket AS bucket_values USING (bucket_index)
  )
  SELECT
    aggregate_metrics.total_users,
    aggregate_metrics.active_members_30d,
    aggregate_metrics.revenue_kobo,
    aggregate_metrics.previous_revenue_kobo,
    aggregate_metrics.orders,
    aggregate_metrics.previous_orders,
    aggregate_metrics.signups,
    aggregate_metrics.previous_signups,
    v_granularity,
    revenue_json.series,
    signup_json.series
  FROM aggregate_metrics
  CROSS JOIN revenue_json
  CROSS JOIN signup_json;
END;
$$;

REVOKE ALL ON FUNCTION public.admin_overview_analytics(date, date, text, text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_overview_analytics(date, date, text, text)
  TO authenticated;
