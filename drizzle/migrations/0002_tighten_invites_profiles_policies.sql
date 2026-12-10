DROP POLICY IF EXISTS "Authenticated users can insert invites" ON public.invites;
CREATE POLICY "Users can insert own invites" ON public.invites FOR INSERT TO authenticated WITH CHECK ((select auth.uid()) = created_by);
DROP POLICY IF EXISTS "Authenticated users can view profiles" ON public.profiles;
CREATE POLICY "Users can view own profile" ON public.profiles FOR SELECT TO authenticated USING ((select auth.uid()) = user_id);