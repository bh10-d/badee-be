import { Body, Controller, Delete, Get, Param, Patch, Post } from '@nestjs/common';
import { Roles } from '../auth/auth.decorators';
import { SpoolsService } from './spools.service';

@Roles('admin', 'operator')
@Controller('api/spools')
export class SpoolsController {
  constructor(private readonly spools: SpoolsService) {}

  @Get()
  list() {
    return this.spools.list();
  }

  @Post()
  create(@Body() body: unknown) {
    return this.spools.create(body);
  }

  @Patch(':id')
  update(@Param('id') id: string, @Body() body: unknown) {
    return this.spools.update(id, body);
  }

  @Delete(':id')
  remove(@Param('id') id: string) {
    return this.spools.remove(id);
  }
}
