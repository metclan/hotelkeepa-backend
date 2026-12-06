INSERT INTO `Permission` (`id`, `code`, `name`, `permissionGroupId`, `updatedAt`)
SELECT UUID(), 'reports:view:activity', 'View Activity Log', `id`, CURRENT_TIMESTAMP(3)
FROM `PermissionGroup`
WHERE `code` = 'reports'
ON DUPLICATE KEY UPDATE `name` = 'View Activity Log';
