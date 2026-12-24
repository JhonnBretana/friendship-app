-- Run this in Supabase SQL Editor (supabase.com > your project > SQL Editor)

-- Reports table
CREATE TABLE reports (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  created_at TIMESTAMPTZ DEFAULT now(),
  reporter_name TEXT NOT NULL DEFAULT 'Unknown',
  reporter_country TEXT DEFAULT '',
  reported_name TEXT NOT NULL DEFAULT 'Unknown',
  reported_country TEXT DEFAULT '',
  reported_ip TEXT DEFAULT '',
  reported_fingerprint TEXT NOT NULL,
  reason TEXT DEFAULT 'other',
  total_reports_on_user INT DEFAULT 1,
  auto_banned BOOLEAN DEFAULT false,
  screenshot_url TEXT DEFAULT NULL
);

-- Banned users table
CREATE TABLE banned_users (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  created_at TIMESTAMPTZ DEFAULT now(),
  fingerprint TEXT NOT NULL UNIQUE,
  name TEXT DEFAULT 'Unknown',
  country TEXT DEFAULT '',
  ip TEXT DEFAULT '',
  reason TEXT DEFAULT 'Manual ban by admin'
);

-- Create storage bucket for screenshots
INSERT INTO storage.buckets (id, name, public)
VALUES ('screenshots', 'screenshots', true)
ON CONFLICT DO NOTHING;

-- Allow public read access to screenshots
CREATE POLICY "Public read access" ON storage.objects
  FOR SELECT USING (bucket_id = 'screenshots');

-- Allow uploads to screenshots bucket (using service key from server)
CREATE POLICY "Allow uploads" ON storage.objects
  FOR INSERT WITH CHECK (bucket_id = 'screenshots');

-- Index for fast fingerprint lookups
CREATE INDEX idx_reports_fingerprint ON reports(reported_fingerprint);
CREATE INDEX idx_banned_fingerprint ON banned_users(fingerprint);
