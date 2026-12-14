-- A shared run can show its elevation gain (whole feet) when the runner chooses to.
-- Null on every post that does not show it. The other stats of a post (pace, time, zone)
-- were always nullable: a post simply leaves out a stat its author chose not to show.
alter table posts add column elevation_gain_ft double precision;
