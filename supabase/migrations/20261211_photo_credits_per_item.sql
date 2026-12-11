-- One AI credit per wardrobe item added, also when one outfit photo adds
-- several items in a single render (edit-clothing-photo `items`).
--
-- reserve_photo_credits takes p_count credits atomically, all or nothing:
-- premium spends the month's credits first (photo_usage.count < p_limit),
-- then the lifetime free credits (free_photo_credits.used < 3), exactly like
-- reserve_usage + consume_free_credit do one at a time. A free account also
-- can't reserve more than its remaining item slots (3 items in total, the RLS
-- cap). Returns how many came from each pool so the server can refund the
-- exact credits of items that could not be made: {"monthly": n, "free": m},
-- or null when there are not enough.

create or replace function public.reserve_photo_credits(
  p_user_id uuid, p_period_start date, p_limit integer, p_count integer
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  is_premium boolean;
  monthly_left integer := 0;
  free_left integer;
  take_monthly integer := 0;
  take_free integer;
begin
  if p_count is null or p_count < 1 or p_count > 8 then
    return null;
  end if;

  is_premium := exists (
    select 1 from public.premium_entitlements
    where user_id = p_user_id and is_active and (expires_at is null or expires_at > now())
  );

  insert into public.free_photo_credits (user_id) values (p_user_id) on conflict (user_id) do nothing;
  select 3 - used into free_left from public.free_photo_credits where user_id = p_user_id for update;
  free_left := greatest(coalesce(free_left, 0), 0);

  if is_premium then
    insert into public.photo_usage as u (user_id, period_start, count, classify_count)
    values (p_user_id, p_period_start, 0, 0)
    on conflict (user_id) do update
      set count = case when u.period_start = excluded.period_start then u.count else 0 end,
          classify_count = case when u.period_start = excluded.period_start then u.classify_count else 0 end,
          period_start = excluded.period_start;
    select greatest(p_limit - count, 0) into monthly_left
      from public.photo_usage where user_id = p_user_id for update;
  else
    free_left := least(free_left, greatest(
      3 - (select count(*) from public.clothing_items where user_id = p_user_id)::integer, 0));
  end if;

  if monthly_left + free_left < p_count then
    return null;
  end if;

  take_monthly := least(monthly_left, p_count);
  take_free := p_count - take_monthly;
  if take_monthly > 0 then
    update public.photo_usage set count = count + take_monthly where user_id = p_user_id;
  end if;
  if take_free > 0 then
    update public.free_photo_credits set used = used + take_free where user_id = p_user_id;
  end if;
  return jsonb_build_object('monthly', take_monthly, 'free', take_free);
end;
$$;

create or replace function public.refund_photo_credits(
  p_user_id uuid, p_period_start date, p_monthly integer, p_free integer
) returns void
language sql security definer set search_path = public as $$
  update public.photo_usage set count = greatest(count - greatest(p_monthly, 0), 0)
   where user_id = p_user_id and period_start = p_period_start and p_monthly > 0;
  update public.free_photo_credits set used = greatest(used - greatest(p_free, 0), 0)
   where user_id = p_user_id and p_free > 0;
$$;

-- Server only (edit-clothing-photo uses the service role), like the
-- one-credit functions: a client must never reserve or refund credits itself.
revoke all on function public.reserve_photo_credits(uuid, date, integer, integer) from public, anon, authenticated;
revoke all on function public.refund_photo_credits(uuid, date, integer, integer) from public, anon, authenticated;
grant execute on function public.reserve_photo_credits(uuid, date, integer, integer) to service_role;
grant execute on function public.refund_photo_credits(uuid, date, integer, integer) to service_role;
