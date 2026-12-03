import { Module } from '@nestjs/common';
import { AppService } from './app.service';
import { CaptionsGateway } from './captions/caption.gateway';
import { RoomService } from './room/room.service';
import { ConfigModule } from '@nestjs/config';
import { TranscriptionService } from './captions/transcription.service';
import { ScheduleModule } from '@nestjs/schedule';
import { AppController } from './app.controller';
import { ChatModule } from './chat/chat.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    ScheduleModule.forRoot(),
    ChatModule,
  ],
  controllers: [AppController],
  providers: [AppService, CaptionsGateway, RoomService, TranscriptionService],
})
export class AppModule {}
