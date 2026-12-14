package com.ethran.notable.di

import com.ethran.notable.activity.ActivityShipper
import com.ethran.notable.activity.EditorActivity
import dagger.Binds
import dagger.Module
import dagger.hilt.InstallIn
import dagger.hilt.components.SingletonComponent

@Module
@InstallIn(SingletonComponent::class)
abstract class ActivityModule {
    @Binds
    abstract fun bindEditorActivity(shipper: ActivityShipper): EditorActivity
}
