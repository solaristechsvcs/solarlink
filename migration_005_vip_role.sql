-- Append the VIP role while retaining existing roles and their enum order.
ALTER TABLE users MODIFY COLUMN role ENUM('user','staff','admin','vip') NOT NULL DEFAULT 'user';
