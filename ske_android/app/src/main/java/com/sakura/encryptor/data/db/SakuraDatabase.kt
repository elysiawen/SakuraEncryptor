package com.sakura.encryptor.data.db

import android.content.Context
import androidx.room.Database
import androidx.room.Room
import androidx.room.RoomDatabase
import androidx.room.migration.Migration
import androidx.sqlite.db.SupportSQLiteDatabase

@Database(
    entities = [
        ProfileEntity::class,
        LocalLibraryEntity::class,
        DownloadTaskEntity::class,
        PlayHistoryEntity::class,
    ],
    version = 5,
    exportSchema = true,
)
abstract class SakuraDatabase : RoomDatabase() {

    abstract fun profileDao(): ProfileDao
    abstract fun localLibraryDao(): LocalLibraryDao
    abstract fun downloadDao(): DownloadDao
    abstract fun historyDao(): HistoryDao

    companion object {
        @Volatile
        private var instance: SakuraDatabase? = null

        /**
         * Profiles gained a backend switch (AList / OpenList).
         *
         * Written out explicitly rather than left to the destructive fallback:
         * upgrading must not throw away the user's saved profiles and their
         * sealed passwords.
         */
        private val MIGRATION_2_3 = object : Migration(2, 3) {
            override fun migrate(db: SupportSQLiteDatabase) {
                db.execSQL(
                    "ALTER TABLE profiles ADD COLUMN provider TEXT NOT NULL DEFAULT 'alist'"
                )
            }
        }

        /**
         * Local libraries became a table of their own.
         *
         * Jumps 3 → 5 on purpose: schema version 4 belongs to another branch, so
         * this one is skipped here to leave that number free. A database at 3
         * upgrades straight to 5 by adding our table; `IF NOT EXISTS` keeps the
         * statement safe if the table somehow already exists.
         */
        private val MIGRATION_3_5 = object : Migration(3, 5) {
            override fun migrate(db: SupportSQLiteDatabase) {
                db.execSQL(
                    "CREATE TABLE IF NOT EXISTS `local_libraries` (" +
                        "`id` INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL, " +
                        "`name` TEXT NOT NULL, " +
                        "`treeUri` TEXT NOT NULL, " +
                        "`sealedPassword` TEXT, " +
                        "`remember` INTEGER NOT NULL, " +
                        "`lastUsedAt` INTEGER NOT NULL)"
                )
            }
        }

        fun get(context: Context): SakuraDatabase =
            instance ?: synchronized(this) {
                instance ?: Room.databaseBuilder(
                    context.applicationContext,
                    SakuraDatabase::class.java,
                    "sakura.db",
                )
                    .addMigrations(MIGRATION_2_3, MIGRATION_3_5)
                    .fallbackToDestructiveMigration()
                    .build()
                    .also { instance = it }
            }
    }
}
