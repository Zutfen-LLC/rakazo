-- Preserve the existing composite foreign key while the bot access migration
-- creates its own index under the original name.
ALTER INDEX "bots_id_spaceId_key" RENAME TO "bots_id_spaceId_memory_port_key";
