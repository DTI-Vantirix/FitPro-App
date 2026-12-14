-- Elevation for runs recorded by the app: how far the runner climbed and came down, in
-- whole feet, worked out on the phone from the altitude of its location fixes. Null when
-- the phone had no usable altitude (and for every run recorded before this); never 0 for
-- "not measured". Per-point elevation is not stored: points stay {lat, lng}.
alter table runs
  add column elevation_gain_ft double precision check (elevation_gain_ft >= 0),
  add column elevation_loss_ft double precision check (elevation_loss_ft >= 0);
